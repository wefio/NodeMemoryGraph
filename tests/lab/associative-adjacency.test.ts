import assert from "node:assert/strict";
import test from "node:test";
import {
  discoveryCases,
  maskedGroups,
  PERSONA_ADJACENCY,
  rulesFrom,
  type Conversation,
  type Document,
} from "../../evals/associative-gnn/adjacency-data.ts";
import { runAdjacency } from "../../evals/associative-gnn/adjacency-discovery.ts";
import { fitBinary, scoreBinary } from "../../evals/associative-gnn/adjacency-model.ts";
import {
  alignPreferenceEpisode,
  personaQuestion,
  personaTurns,
} from "../../evals/associative-gnn/adjacency-personamem.ts";

function document(
  id: string,
  sessionId: string,
  eventTime: string,
  ordinal: number,
  statement: string,
  vector: number[],
): Document {
  return {
    id,
    sessionId,
    eventTime,
    statement,
    turnOrdinal: ordinal,
    nodeId: "",
    combinedScore: 0,
    speaker: undefined,
    vector: Float32Array.from(vector),
    terms: new Set(statement.split(" ")),
  };
}

function fixture(id: string): Conversation {
  const docs = [
    document("A", "s1", "2026-01-02", 0, "drawbridge loose", [1, 0]),
    document("B", "s1", "2026-01-02", 1, "hinges checked", [0.8, 0.6]),
    document("C", "s2", "2026-01-02", 0, "the road closed", [0.5, 0.8]),
    document("D", "s3", "2026-02-03", 0, "gearbox repaired", [0.6, 0.8]),
    document("E", "s4", "2026-03-03", 0, "drawbridge inspection", [0.9, 0.4]),
    document("F", "s4", "2026-03-03", 1, "new paint", [0.1, 0.9]),
  ];
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  return {
    id,
    documents: docs,
    byId,
    relations: new Map(),
    questions: [
      {
        id: `${id}:1`,
        question: "What was repaired?",
        category: "1",
        evidence: ["A", "D"],
        vector: Float32Array.of(1, 0),
      },
    ],
  };
}

test("masked links and rule-missed candidates use distinct label paths", () => {
  const conversation = fixture("dialogue-1");
  const anchor = conversation.documents[0]!;
  const rules = rulesFrom(conversation, anchor);
  assert.deepEqual([...rules.turn], ["B"]);
  assert.deepEqual([...rules.day], ["B", "C"]);
  assert.deepEqual([...rules.concept], ["E"]);
  const masked = maskedGroups(conversation)[0]!;
  assert.equal(masked.source, "A");
  assert.deepEqual(masked.candidates.find(({ id }) => id === "B")?.labels, [true, true, false]);
  const [known] = discoveryCases(conversation, "known_anchor");
  assert.deepEqual(known?.primary, ["A"]);
  assert.deepEqual(known?.missedGold, ["D"]);
  assert.deepEqual(
    known?.candidates.map(({ id }) => id),
    ["D", "F"],
  );
});

test("adjacency folds hold out conversations and preserve the same evidence budget", () => {
  const report = runAdjacency([fixture("dialogue-1"), fixture("dialogue-2")]);
  assert.equal(report.questions.length, 4);
  assert.ok(report.folds.every(({ train, test }) => train.every((id) => !test.includes(id))));
  for (const item of report.questions.filter(({ mode }) => mode === "known_anchor")) {
    const pools = item.arms.map(({ links }) => links.map(({ target }) => target).sort());
    assert.ok(pools.every((pool) => pool.join(",") === "D,F"));
    assert.ok(item.arms.every(({ gold, coEvidence }) => gold === 1 && coEvidence === 1));
  }
});

test("a trained pair scorer ranks the labeled feature higher", () => {
  const model = fitBinary([
    { features: [0, 1], positive: false },
    { features: [1, 1], positive: true },
  ]);
  assert.ok(scoreBinary(model, [0, 1]) < scoreBinary(model, [1, 1]));
});

test("PersonaMem aligns a whole episode and keeps only its user evidence", () => {
  const user = { role: "user", content: "I now travel by train." };
  const reply = { role: "assistant", content: "Let's plan for rail travel." };
  const history = [
    { role: "system", content: "Profile metadata" },
    ...Array.from({ length: 18 }, (_, index) => ({
      role: "assistant",
      content: `Filler ${index}`,
    })),
    user,
    reply,
    user,
  ];
  const turns = personaTurns(history);
  assert.deepEqual(
    alignPreferenceEpisode(turns, [{ ...user, content: "i now travel  by train." }, reply]),
    {
      status: "matched",
      ids: ["m19"],
    },
  );
  assert.equal(alignPreferenceEpisode(turns, [user]).status, "ambiguous");
  assert.equal(
    alignPreferenceEpisode(turns, [user, { ...reply, content: "Different reply" }]).status,
    "absent",
  );
  assert.equal(turns.find(({ id }) => id === "m19")?.sessionId, "chunk-0");
  assert.equal(turns.find(({ id }) => id === "m20")?.sessionId, "chunk-1");
  assert.ok(turns.every(({ eventTime }) => eventTime === null));
});

test("PersonaMem embeds the content of the serialized user question", () => {
  assert.equal(
    personaQuestion("{'role': 'user', 'content': \"Where's the station?\"}"),
    "Where's the station?",
  );
  assert.equal(personaQuestion("  Where is the station?  "), "Where is the station?");
});

test("PersonaMem counts rule-missed evidence even when the frozen primary contains no gold", () => {
  const inherited = fixture("persona");
  const documents = inherited.documents.map((doc) => ({
    ...doc,
    speaker: doc.id === "D" ? "user" : "assistant",
    eventTime: null,
  }));
  const conversation: Conversation = {
    ...inherited,
    documents,
    byId: new Map(documents.map((doc) => [doc.id, doc])),
    questions: inherited.questions.map((question) => ({
      ...question,
      evidence: ["D"],
      updated: true,
    })),
  };
  const row = discoveryCases(conversation, "frozen", PERSONA_ADJACENCY)[0]!;
  assert.deepEqual(row.exposedGold, []);
  assert.deepEqual(row.missedGold, ["D"]);
  assert.deepEqual(
    row.candidates.map(({ id }) => id),
    ["D"],
  );
});
