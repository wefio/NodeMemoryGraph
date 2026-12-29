import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DATASET_NAMES, loadDataset, unwrapPersonaQuery } from "../../evals/retrieval/datasets.ts";

function fixtureRoot(): string {
  return mkdtempSync(join(tmpdir(), "nmg-retrieval-datasets-"));
}

test("PersonaMem loader preserves official related snippets as exact retrieval gold", () => {
  const root = fixtureRoot();
  const base = join(root, "personamem_v2", "benchmark", "text");
  const chatDir = join(root, "personamem_v2", "data", "chat_history_32k");
  mkdirSync(base, { recursive: true });
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(
    join(chatDir, "persona-1.json"),
    JSON.stringify({
      metadata: { persona_id: "persona-1" },
      chat_history: [
        { role: "system", content: "private benchmark instruction" },
        { role: "user", content: "I prefer jasmine tea." },
        { role: "assistant", content: "I will remember that." },
      ],
    }),
  );
  const snippet = JSON.stringify([{ role: "user", content: "I prefer jasmine tea." }]);
  const escapedSnippet = `"${snippet.replaceAll('"', '""')}"`;
  writeFileSync(
    join(base, "benchmark.csv"),
    [
      "persona_id,chat_history_32k_link,user_query,pref_type,related_conversation_snippet",
      `persona-1,data/chat_history_32k/persona-1.json,What tea do I prefer?,explicit,${escapedSnippet}`,
    ].join("\n"),
  );

  const dataset = loadDataset("personamem", { full: true }, root);
  assert.equal(dataset.direction, "gold-in-candidate");
  assert.deepEqual(dataset.questions[0]?.golds, ["I prefer jasmine tea."]);
  assert.deepEqual(
    dataset.conversations[0]?.messages.map((message) => message.content),
    ["I prefer jasmine tea.", "I will remember that."],
  );
});

test("unwrapPersonaQuery strips Python and JSON role/content wrappers cleanly", () => {
  assert.equal(
    unwrapPersonaQuery("{'role': 'user', 'content': 'What tea do I prefer?'}"),
    "What tea do I prefer?",
  );
  assert.equal(
    unwrapPersonaQuery(`{'role': 'user', 'content': "What's my favorite tea?"}`),
    "What's my favorite tea?",
  );
  assert.equal(
    unwrapPersonaQuery("{'role': 'user', 'content': 'What\\'s my tea?'}"),
    "What's my tea?",
  );
  assert.equal(
    unwrapPersonaQuery('{"role": "user", "content": "Plain JSON query"}'),
    "Plain JSON query",
  );
  assert.equal(unwrapPersonaQuery("  What tea do I prefer?  "), "What tea do I prefer?");
});

test("PersonaMem loader unwraps serialized user_query dict wrappers", () => {
  const root = fixtureRoot();
  const base = join(root, "personamem_v2", "benchmark", "text");
  const chatDir = join(root, "personamem_v2", "data", "chat_history_32k");
  mkdirSync(base, { recursive: true });
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(
    join(chatDir, "persona-2.json"),
    JSON.stringify({
      metadata: { persona_id: "persona-2" },
      chat_history: [{ role: "user", content: "I like oolong tea." }],
    }),
  );
  const query = `{'role': 'user', 'content': "What's my tea preference?"}`;
  const escapedQuery = `"${query.replaceAll('"', '""')}"`;
  const snippet = JSON.stringify([{ role: "user", content: "I like oolong tea." }]);
  const escapedSnippet = `"${snippet.replaceAll('"', '""')}"`;
  writeFileSync(
    join(base, "benchmark.csv"),
    [
      "persona_id,chat_history_32k_link,user_query,pref_type,related_conversation_snippet",
      `persona-2,data/chat_history_32k/persona-2.json,${escapedQuery},explicit,${escapedSnippet}`,
    ].join("\n"),
  );

  const dataset = loadDataset("personamem", { full: true }, root);
  assert.equal(dataset.questions[0]?.query, "What's my tea preference?");
});

test("retrieval DATASET_NAMES excludes HaluMem and keeps the four gold-evidence suites", () => {
  assert.deepEqual(DATASET_NAMES, ["locomo", "longmemeval", "beam", "personamem"]);
});

test("LoCoMo loader prefers locomo_refined.json and falls back to locomo10.json", () => {
  const root = fixtureRoot();
  const base = join(root, "locomo");
  mkdirSync(base, { recursive: true });
  writeFileSync(
    join(base, "locomo10.json"),
    JSON.stringify([
      {
        conversation: {
          speaker_a: "Alice",
          speaker_b: "Bob",
          session_1_date_time: "1:56 pm on 8 May, 2023",
          session_1: [{ speaker: "Alice", dia_id: "D1:1", text: "I bought a telescope." }],
        },
        qa: [{ question: "Fallback question?", evidence: ["D1:1"], category: 1 }],
      },
    ]),
  );

  const fallback = loadDataset("locomo", { full: true }, root);
  assert.match(fallback.dataPath, /locomo10\.json$/u);
  assert.equal(fallback.conversations[0]?.messages[0]?.chat_time, "2023-05-08T13:56:00.000Z");
  assert.equal(fallback.questions[0]?.query, "Fallback question?");

  writeFileSync(
    join(base, "locomo_refined.json"),
    JSON.stringify([
      {
        conversation: {
          speaker_a: "Alice",
          speaker_b: "Bob",
          session_1_date_time: "1:56 pm on 8 May, 2023",
          session_1: [{ speaker: "Alice", dia_id: "D1:1", text: "I bought a telescope." }],
        },
        qa: [{ question: "Refined question?", evidence: ["D1:1"], category: 1 }],
      },
    ]),
  );

  const refined = loadDataset("locomo", { full: true }, root);
  assert.match(refined.dataPath, /locomo_refined\.json$/u);
  assert.equal(refined.questions[0]?.query, "Refined question?");
});
