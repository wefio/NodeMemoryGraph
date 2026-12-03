import { createHash, randomBytes } from "node:crypto";
import type { MemorySecretRecord } from "../backends/backend.ts";
import type {
  HistoryRecord,
  MemoryContext,
  MemoryMarker,
  MemoryRecord,
  MemorySearchResult,
  RememberResult,
} from "./types.ts";

export type SecretPolicy = "store" | "reject";

export interface ExtractedSecret {
  readonly id: string;
  readonly kind: string;
  readonly value: string;
}

export interface SecretPointerTarget {
  readonly refId: string;
  readonly secretId: string;
  readonly memoryId: string;
}

export const INTERNAL_SECRET_PREFIX = "NMG_SECRET:";
export const EPHEMERAL_REF_PREFIX = "NMG_REF:";

const INTERNAL_TOKEN_RE = /\[NMG_SECRET:([A-Za-z0-9_-]+)\]/g;
const EPHEMERAL_TOKEN_RE = /\bNMG_REF:([a-f0-9]{12})\b/gi;
const VAULTED_PLACEHOLDER_PREFIX_RE = /^\[NMG_(?:SECRET|REF):[^\]]+\]/;

interface SecretRule {
  readonly kind: string;
  readonly pattern: RegExp;
  readonly hasParts: boolean;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    kind: "private_key",
    pattern:
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----(?:(?!"|-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)[\s\S])*?(?:-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?=")|$)/gi,
    hasParts: false,
  },
  {
    kind: "bearer_token",
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi,
    hasParts: true,
  },
  {
    kind: "api_key",
    pattern: /\b((?:sk|pk)-(?:live|test|prod)-[A-Za-z0-9_-]{8,})\b/gi,
    hasParts: false,
  },
  {
    kind: "api_key",
    pattern: /\b(sk-[A-Za-z0-9_-]{12,})\b/gi,
    hasParts: false,
  },
  {
    kind: "credential_kv",
    pattern:
      /\b((?:api[_ -]?key|access[_ -]?token|auth(?:orization)?[_ -]?token|password|passwd|(?:client|app|api|jwt|auth|signing|webhook|consumer|shared|session|cookie|token|master|private)[_ -]?secret|secret[_ -]?(?:key|token|value))\b\s*[:=]\s*["']?)([^\s"'\\]+)/gi,
    hasParts: true,
  },
  {
    kind: "secret_kv",
    pattern: /\b(secret\b\s*=\s*["']?)([^\s"'\\]+)/gi,
    hasParts: true,
  },
  {
    kind: "secret_kv",
    pattern:
      /\b(secret["']?\s*:\s*["']?)(?=[A-Za-z0-9._~+/=-]{8,}(?:["']|\s|$))(?=[A-Za-z0-9._~+/=-]*[\d_+/=])([A-Za-z0-9._~+/=-]{8,})(["']?)/gi,
    hasParts: true,
  },
];

interface SecretSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: string;
  readonly value: string;
}

function collectSecretSpans(text: string): SecretSpan[] {
  const candidates: SecretSpan[] = [];
  for (const rule of SECRET_RULES) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    for (const match of text.matchAll(regex)) {
      if (match.index === undefined) continue;
      const prefix = rule.hasParts ? (match[1] ?? "") : "";
      const value = rule.hasParts ? (match[2] ?? "") : match[0];
      const suffix = rule.hasParts ? (match[3] ?? "") : "";
      if (!value || VAULTED_PLACEHOLDER_PREFIX_RE.test(value)) continue;
      const start = match.index + prefix.length;
      const end = match.index + match[0].length - suffix.length;
      if (end <= start) continue;
      candidates.push({ start, end, kind: rule.kind, value });
    }
  }
  candidates.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const selected: SecretSpan[] = [];
  let cursor = 0;
  for (const span of candidates) {
    if (span.start < cursor) continue;
    selected.push(span);
    cursor = span.end;
  }
  return selected;
}

export function hasSecretSpan(text: string): boolean {
  return collectSecretSpans(text).length > 0;
}

export function extractSecretsFromText(
  text: string,
  makeId: (index: number, value: string) => string,
): { sanitized: string; secrets: ExtractedSecret[] } {
  const spans = collectSecretSpans(text);
  if (!spans.length) return { sanitized: text, secrets: [] };
  const parts: string[] = [];
  const secrets: ExtractedSecret[] = [];
  let cursor = 0;
  spans.forEach((span, index) => {
    const id = makeId(index, span.value);
    parts.push(text.slice(cursor, span.start), `[${INTERNAL_SECRET_PREFIX}${id}]`);
    secrets.push({ id, kind: span.kind, value: span.value });
    cursor = span.end;
  });
  parts.push(text.slice(cursor));
  return { sanitized: parts.join(""), secrets };
}

export function extractInternalSecretIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(INTERNAL_TOKEN_RE)) {
    if (match[1]) ids.push(match[1]);
  }
  return ids;
}

export function restoreInternalSecrets(
  text: string,
  values: ReadonlyMap<string, string>,
  onlyIds?: ReadonlySet<string>,
): string {
  if (!text.includes(INTERNAL_SECRET_PREFIX)) return text;
  return text.replace(INTERNAL_TOKEN_RE, (full, id: string) => {
    if (onlyIds && !onlyIds.has(id)) return full;
    return values.get(id) ?? full;
  });
}

function normalizePointerToken(raw: string): string | undefined {
  const trimmed = raw.trim();
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1).trim() : trimmed;
  const match = /^NMG_REF:([a-f0-9]{12})$/i.exec(unwrapped);
  return match ? `${EPHEMERAL_REF_PREFIX}${match[1]!.toLowerCase()}` : undefined;
}

/** Process-ephemeral pointer index keeping only (refId <-> secretId, memoryId), never plaintext. */
export class EphemeralSecretPointerRegistry {
  private readonly secretToRef = new Map<string, string>();
  private readonly refToTarget = new Map<string, { secretId: string; memoryId: string }>();

  pointerFor(secretId: string, memoryId: string): string {
    const existing = this.secretToRef.get(secretId);
    if (existing) {
      this.refToTarget.set(existing, { secretId, memoryId });
      return existing;
    }
    let refId: string;
    do {
      refId = `${EPHEMERAL_REF_PREFIX}${randomBytes(6).toString("hex")}`;
    } while (this.refToTarget.has(refId));
    this.secretToRef.set(secretId, refId);
    this.refToTarget.set(refId, { secretId, memoryId });
    return refId;
  }

  resolvePointer(input: string): SecretPointerTarget | undefined {
    const refId = normalizePointerToken(input);
    if (!refId) return undefined;
    const target = this.refToTarget.get(refId);
    return target ? { refId, ...target } : undefined;
  }

  findPointersInText(text: string): SecretPointerTarget[] {
    const found: SecretPointerTarget[] = [];
    const seen = new Set<string>();
    for (const match of text.matchAll(EPHEMERAL_TOKEN_RE)) {
      const refId = `${EPHEMERAL_REF_PREFIX}${match[1]!.toLowerCase()}`;
      if (seen.has(refId)) continue;
      const target = this.refToTarget.get(refId);
      if (target) {
        seen.add(refId);
        found.push({ refId, ...target });
      }
    }
    return found;
  }

  rewriteToPointers(text: string, memoryId: string): string {
    if (!text.includes(INTERNAL_SECRET_PREFIX)) return text;
    return text.replace(INTERNAL_TOKEN_RE, (_full, secretId: string) => {
      return `[${this.pointerFor(secretId, memoryId)}]`;
    });
  }

  forgetMemory(memoryId: string): void {
    for (const [refId, target] of this.refToTarget) {
      if (target.memoryId === memoryId) {
        this.refToTarget.delete(refId);
        this.secretToRef.delete(target.secretId);
      }
    }
  }
}

export interface SecretWritableInput {
  readonly statement: string;
  readonly evidence?: string;
  readonly evidenceSource?: { readonly content: string };
  readonly importedEvidence?: { readonly content: string };
  readonly markers?: readonly MemoryMarker[];
}

function deterministicSecretId(
  operationId: string,
  slot: number,
  field: string,
  index: number,
  value: string,
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([operationId, slot, field, index, value]))
    .digest("hex")
    .slice(0, 16);
  return `sec_${hash}`;
}

function appendSecretMarker(
  markers: readonly MemoryMarker[] | undefined,
  secrets: readonly ExtractedSecret[],
): MemoryMarker[] | undefined {
  if (!secrets.length) return markers ? [...markers] : undefined;
  const filtered = (markers ?? []).filter((marker) => marker.kind !== "secret_store");
  filtered.push({
    kind: "secret_store",
    attributes: {
      count: String(secrets.length),
    },
  });
  return filtered;
}

export function sanitizeSecretWriteInput<T extends SecretWritableInput>(
  input: T,
  operationId: string,
  slot: number,
): { input: T; secrets: ExtractedSecret[] } {
  const collected = new Map<string, ExtractedSecret>();
  const runField = (text: string, field: string): string => {
    const { sanitized, secrets } = extractSecretsFromText(text, (idx, value) =>
      deterministicSecretId(operationId, slot, field, idx, value),
    );
    for (const secret of secrets) collected.set(secret.id, secret);
    return sanitized;
  };

  const statement = runField(input.statement, "statement");
  const evidence = input.evidence !== undefined ? runField(input.evidence, "evidence") : undefined;
  const shareEvidenceField =
    input.evidence !== undefined &&
    input.evidenceSource !== undefined &&
    input.evidenceSource.content.trim().toLocaleLowerCase() ===
      input.evidence.trim().toLocaleLowerCase();
  const evidenceSource = input.evidenceSource
    ? {
        ...input.evidenceSource,
        content: runField(
          input.evidenceSource.content,
          shareEvidenceField ? "evidence" : "evidenceSource",
        ),
      }
    : undefined;
  const importedEvidence = input.importedEvidence
    ? {
        ...input.importedEvidence,
        content: runField(input.importedEvidence.content, "importedEvidence"),
      }
    : undefined;

  const secrets = [...collected.values()];
  if (!secrets.length) return { input, secrets: [] };
  const next: T = {
    ...input,
    statement,
    ...(evidence !== undefined ? { evidence } : {}),
    ...(evidenceSource !== undefined ? { evidenceSource } : {}),
    ...(importedEvidence !== undefined ? { importedEvidence } : {}),
    markers: appendSecretMarker(input.markers, secrets),
  };
  return { input: next, secrets };
}

export function toMemorySecretRecords(
  extracted: readonly ExtractedSecret[],
  result: RememberResult,
  createdAt: string,
): MemorySecretRecord[] {
  const retainedText = `${result.memory.statement}\n${result.history.content}`;
  return extracted
    .filter((secret) => retainedText.includes(`[${INTERNAL_SECRET_PREFIX}${secret.id}]`))
    .map((secret) => ({
      id: secret.id,
      memoryId: result.memory.id,
      kind: secret.kind,
      value: secret.value,
      createdAt,
    }));
}

export function projectRememberResultWithPointers(
  result: RememberResult,
  pointers: EphemeralSecretPointerRegistry,
): RememberResult {
  const memoryId = result.memory.id;
  const statement = pointers.rewriteToPointers(result.memory.statement, memoryId);
  const content = pointers.rewriteToPointers(result.history.content, memoryId);
  if (statement === result.memory.statement && content === result.history.content) return result;
  return {
    ...result,
    memory: statement === result.memory.statement ? result.memory : { ...result.memory, statement },
    history: content === result.history.content ? result.history : { ...result.history, content },
  };
}

function projectTextWithSecrets(
  text: string,
  memoryId: string,
  pointers: EphemeralSecretPointerRegistry,
  values: ReadonlyMap<string, string>,
  reveal?: ReadonlySet<string> | "all",
): string {
  const restored =
    reveal && values.size
      ? restoreInternalSecrets(text, values, reveal === "all" ? undefined : reveal)
      : text;
  return pointers.rewriteToPointers(restored, memoryId);
}

function projectHistoryWithSecrets(
  record: HistoryRecord,
  memoryId: string,
  pointers: EphemeralSecretPointerRegistry,
  values: ReadonlyMap<string, string>,
  reveal?: ReadonlySet<string> | "all",
): HistoryRecord {
  const content = projectTextWithSecrets(record.content, memoryId, pointers, values, reveal);
  return content === record.content ? record : { ...record, content };
}

function projectSearchResultWithSecrets(
  result: MemorySearchResult,
  pointers: EphemeralSecretPointerRegistry,
  values: ReadonlyMap<string, string>,
  reveal?: ReadonlySet<string> | "all",
): MemorySearchResult {
  const memoryId = result.memory.id;
  const statement = projectTextWithSecrets(
    result.memory.statement,
    memoryId,
    pointers,
    values,
    reveal,
  );
  const evidence = projectHistoryWithSecrets(result.evidence, memoryId, pointers, values, reveal);
  const evidenceRecords = result.evidenceRecords.map((item) =>
    projectHistoryWithSecrets(item, memoryId, pointers, values, reveal),
  );
  const memory: MemoryRecord =
    statement === result.memory.statement ? result.memory : { ...result.memory, statement };
  return { ...result, memory, evidence, evidenceRecords };
}

export function collectContextSecretIds(
  context: MemoryContext,
  reveal?: ReadonlySet<string> | "all",
): string[] {
  if (!reveal) return [];
  const found = new Set<string>();
  const collect = (text: string) => {
    for (const id of extractInternalSecretIds(text)) {
      if (reveal === "all" || reveal.has(id)) found.add(id);
    }
  };
  for (const row of context.results) {
    collect(row.memory.statement);
    collect(row.evidence.content);
    for (const rec of row.evidenceRecords) collect(rec.content);
  }
  for (const entry of context.userProfile ?? []) collect(entry.statement);
  return [...found];
}

export function rewriteContextWithSecrets(
  context: MemoryContext,
  pointers: EphemeralSecretPointerRegistry,
  values: ReadonlyMap<string, string>,
  reveal?: ReadonlySet<string> | "all",
): MemoryContext {
  const results = context.results.map((row) =>
    projectSearchResultWithSecrets(row, pointers, values, reveal),
  );
  const userProfile = context.userProfile?.map((entry) => ({
    ...entry,
    statement: projectTextWithSecrets(entry.statement, entry.memoryId, pointers, values, reveal),
  }));
  const associativeCues = context.associativeCues?.map((cue) => ({
    ...cue,
    cue: pointers.rewriteToPointers(cue.cue, cue.memoryId),
  }));
  return {
    ...context,
    results,
    ...(userProfile ? { userProfile } : {}),
    ...(associativeCues ? { associativeCues } : {}),
  };
}
