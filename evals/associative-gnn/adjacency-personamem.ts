import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseCsvRecords, parsePythonLiteral, PINNED_DEFAULTS } from "../retrieval/datasets.ts";
import {
  encodeConversation,
  type Conversation,
  type SourceQuestion,
  type Turn,
} from "./adjacency-data.ts";
import type { LocalBgeHandle } from "./bge-embedder.ts";

// OmniMemEval's PersonaMem ingestion batches the raw history before removing system messages.
const BATCH_MESSAGES = 20;
export const PERSONA_QUESTION_LIMIT = PINNED_DEFAULTS.personamem.limit;

type Message = { role: string; content: string };

function normalizeMessage(content: string) {
  return content.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

export function personaQuestion(raw: string): string {
  const source = raw.trim();
  if (!source.startsWith("{")) return source;
  const parsed = parsePythonLiteral(source) as { content?: unknown };
  assert.ok(
    typeof parsed.content === "string" && parsed.content.trim(),
    "Missing PersonaMem question content",
  );
  return parsed.content.trim();
}

function messageKey(turn: Message) {
  return turn.role + "\u0000" + normalizeMessage(turn.content);
}

function messageArray(raw: unknown): Message[] {
  assert.ok(Array.isArray(raw), "Expected PersonaMem message array");
  return raw.map(({ role, content }) => {
    assert.ok(
      typeof role === "string" && typeof content === "string",
      "Invalid PersonaMem message",
    );
    return { role, content };
  });
}

export function personaTurns(history: readonly Message[]): Turn[] {
  return history.flatMap(({ role, content }, index) => {
    if (role === "system" || !content.trim()) return [];
    return [
      {
        id: `m${index}`,
        statement: content,
        speaker: role,
        sessionId: `chunk-${Math.floor(index / BATCH_MESSAGES)}`,
        turnOrdinal: index % BATCH_MESSAGES,
        eventTime: null,
        combinedScore: 0,
        nodeId: "",
      },
    ];
  });
}

type Alignment = {
  readonly status: "matched" | "absent" | "ambiguous";
  readonly ids: readonly string[];
};

function historyKey(turn: Turn) {
  return messageKey({ role: turn.speaker ?? "", content: turn.statement });
}

/** An episode must resolve to a unique contiguous run with the same roles and normalized text. */
export function alignPreferenceEpisode(
  turns: readonly Turn[],
  snippet: readonly Message[],
): Alignment {
  const keys = snippet.map(messageKey);
  if (!keys.length) return { status: "absent", ids: [] };
  const starts = turns.flatMap((turn, index) =>
    historyKey(turn) === keys[0] &&
    keys.every((key, offset) => turns[index + offset] && historyKey(turns[index + offset]!) === key)
      ? [index]
      : [],
  );
  if (starts.length !== 1) return { status: starts.length ? "ambiguous" : "absent", ids: [] };
  const ids = turns
    .slice(starts[0]!, starts[0]! + snippet.length)
    .filter(({ speaker }) => speaker === "user")
    .map(({ id }) => id);
  return ids.length === 0 ? { status: "absent", ids } : { status: "matched", ids };
}

interface PersonaRow {
  readonly id: string;
  readonly file: string;
  readonly snippet: Message[];
  readonly question: string;
  readonly category: string;
  readonly updated: boolean;
}

function readRows(text: string, limit: number) {
  const raw = parseCsvRecords(text);
  assert.ok(limit > 0 && limit <= raw.length, "Question limit exceeds the dataset size");
  const groups = new Map<string, PersonaRow[]>();
  for (const [index, row] of raw.slice(0, limit).entries()) {
    const id = row.persona_id?.trim();
    const file = row.chat_history_32k_link?.trim();
    const question = row.user_query && personaQuestion(row.user_query);
    assert.ok(id && file && question && row.related_conversation_snippet);
    const group = groups.get(id) ?? [];
    group.push({
      id: `personamem:${id}:${index}`,
      file,
      question,
      snippet: messageArray(JSON.parse(row.related_conversation_snippet)),
      category: row.pref_type?.trim() || "unknown",
      updated: row.updated?.trim().toLowerCase() === "true",
    });
    groups.set(id, group);
  }
  return groups;
}

function loadHistory(root: string, file: string) {
  const path = resolve(root, file);
  const local = relative(root, path);
  assert.ok(
    local && !local.startsWith("..") && !isAbsolute(local),
    "PersonaMem history must be inside the source directory",
  );
  const raw = readFileSync(path, "utf8");
  const { chat_history } = JSON.parse(raw) as { chat_history: unknown };
  return { raw, turns: personaTurns(messageArray(chat_history)) };
}

function questionsFor(turns: readonly Turn[], rows: readonly PersonaRow[]) {
  const questions: Array<Omit<SourceQuestion, "vector">> = [];
  const alignment = { matched: 0, absent: 0, ambiguous: 0, updated: 0, updatedMatched: 0 };
  const directives = new Set(
    turns
      .filter(
        ({ speaker, statement }) =>
          speaker === "user" && /^(?:please\s+)?forget\b/iu.test(statement.trim()),
      )
      .map(({ id }) => id),
  );
  for (const { id, question, category, updated, snippet } of rows) {
    const { status, ids } = alignPreferenceEpisode(turns, snippet);
    alignment[status] += 1;
    if (updated) alignment.updated += 1;
    if (status !== "matched") continue;
    if (updated) alignment.updatedMatched += 1;
    const forgetEvidence =
      category === "ask_to_forget" ? ids.filter((id) => directives.has(id)) : undefined;
    questions.push({ id, question, category, evidence: ids, updated, forgetEvidence });
  }
  return { questions, alignment };
}

export async function loadPersonaConversations(
  root: string,
  embedder: LocalBgeHandle,
  limit: number = PERSONA_QUESTION_LIMIT,
  personaLimit?: number,
) {
  const path = join(root, "benchmark/text/benchmark.csv");
  const source = readFileSync(path, "utf8");
  const digest = createHash("sha256").update(source);
  const groups = readRows(source, limit);
  const selected = [...groups].slice(0, personaLimit ?? groups.size);
  assert.ok(selected.length >= 2 && selected.length === (personaLimit ?? groups.size));
  const conversations: Conversation[] = [];
  const alignment = [];
  for (const [id, rows] of selected) {
    const file = rows[0]!.file;
    assert.ok(
      rows.every((row) => row.file === file),
      `Multiple histories for persona ${id}`,
    );
    const { raw, turns } = loadHistory(root, file);
    digest.update("\u0000").update(raw);
    const { questions, alignment: counts } = questionsFor(turns, rows);
    conversations.push(await encodeConversation(`personamem:${id}`, turns, questions, embedder));
    alignment.push({ id, total: rows.length, ...counts });
    console.log(
      `Encoded persona ${id}: ${turns.length} turns, ${questions.length}/${rows.length} episodes aligned`,
    );
  }
  return { conversations, path, sha256: digest.digest("hex"), alignment };
}
