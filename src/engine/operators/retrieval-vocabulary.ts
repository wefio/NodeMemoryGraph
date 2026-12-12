import { RowMemo } from "../../compute/row-memo.ts";
import { normalize } from "../memory-normalization.ts";

export interface TermField {
  readonly length: number;
  readonly frequencies: ReadonlyMap<string, number>;
}

export function termField(tokens: readonly string[]): TermField {
  const frequencies = new Map<string, number>();
  for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
  return { length: tokens.length, frequencies };
}

/** Engine-local memo for deterministic field statistics. Keys include exact content and tokenizer. */
export class RetrievalVocabulary {
  private normalization?: RowMemo<string>;
  get normalizedText() {
    return (this.normalization ??= new RowMemo({
      name: "normalizeStatement",
      evaluate: normalize,
      maxBytes: this.maxBytes,
      maxEntries: 65536,
      outputBytes: (value) => value.length * 2,
    }));
  }

  private readonly entries = new Map<string, { field: TermField; bytes: number }>();
  private usedBytes = 0;

  private readonly maxBytes: number;

  constructor(maxBytes = 32 * 1024 * 1024) {
    this.maxBytes = maxBytes;
  }

  field(lane: string, text: string, tokenize: () => readonly string[]): TermField {
    const key = lane + "\0" + text;
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.field;
    }
    const field = termField(tokenize());
    // Apply a conservative estimate for the stored string and map entries.
    const bytes =
      128 +
      key.length * 2 +
      [...field.frequencies.keys()].reduce((sum, term) => sum + 72 + term.length * 2, 0);
    if (bytes > this.maxBytes) return field;
    while (this.usedBytes + bytes > this.maxBytes) {
      const first = this.entries.keys().next().value!;
      this.usedBytes -= this.entries.get(first)!.bytes;
      this.entries.delete(first);
    }
    this.entries.set(key, { field, bytes });
    this.usedBytes += bytes;
    return field;
  }
}
