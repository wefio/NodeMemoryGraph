import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { parse } from "yaml";

import { loadPrompts, renderDisclosure } from "../../src/surface/prompts/load.ts";

const SECTIONS = [
  "search_description",
  "get_description",
  "remember_description",
  "mcp_remember_description",
  "board_description",
  "reason_description",
  "reason_action_parameter_description",
  "reason_node_id_parameter_description",
  "reason_kind_parameter_description",
  "reason_content_parameter_description",
  "reason_status_parameter_description",
  "reason_importance_parameter_description",
  "reason_evidence_refs_parameter_description",
  "reason_source_id_parameter_description",
  "reason_target_id_parameter_description",
  "reason_relation_parameter_description",
  "board_action_parameter_description",
  "board_task_id_parameter_description",
  "board_content_parameter_description",
  "remember_action_parameter_description",
  "mcp_remember_action_parameter_description",
  "remember_memory_id_parameter_description",
  "remember_new_memory_id_parameter_description",
  "remember_superseded_memory_id_parameter_description",
  "remember_related_memory_id_parameter_description",
  "remember_relation_judgement_parameter_description",
  "recall_triggers_parameter_description",
  "node_name_parameter_description",
  "state_key_parameter_description",
  "external_source_parameter_description",
  "evidence_parameter_description",
  "source_actor_parameter_description",
  "active_graph_id_parameter_description",
  "mcp_active_graph_id_parameter_description",
  "feedback_note_parameter_description",
  "feedback_label_parameter_description",
  "semantic_task_id_parameter_description",
  "claim_outcome_parameter_description",
  "claim_outcome_source_parameter_description",
  "claim_source_lineage_parameter_description",
  "claim_indexes_parameter_description",
  "search_query_parameter_description",
  "search_queries_parameter_description",
  "search_progression_required",
  "search_recommendation",
  "shadow_claim_outcome_nudge",
  "search_disclosure",
  "get_disclosure",
  "deferred_hint",
  "get_hint",
  "forget_hint",
  "in_context_title",
  "memory_policy",
] as const;

test("loadPrompts reads every prompt section from the yaml source", () => {
  const prompts = loadPrompts();
  const source = parse(
    readFileSync(
      resolve(import.meta.dirname, "../../src/surface/prompts/nmg-prompts.yaml"),
      "utf8",
    ),
  );
  assert.deepEqual(prompts, source, "generated runtime prompts must match the YAML source");
  for (const key of SECTIONS) {
    assert.ok(
      typeof prompts[key] === "string" && prompts[key].length > 0,
      `${key} must be a non-empty string`,
    );
  }
});

test("search disclosure explains previews and safeguards without repeating the row template", () => {
  const text = loadPrompts().search_disclosure;
  assert.match(text, /NMG candidates/u);
  assert.match(text, /previews only, not evidence/u);
  assert.match(
    text,
    /ordering reflects reranking\/expansion rather than confidence or truth probability/u,
  );
  assert.match(text, /lower-ranked items may still be useful/u);
  assert.match(text, /nmg_get with key \+ activeGraphId/u);
  assert.doesNotMatch(text, /node=|\[external\]|SOURCE=/u);
  assert.doesNotMatch(text, /^format:|^fields:/mu);
  assert.doesNotMatch(text, /tier=L|score=|qpp=|latency=|tokens?=/iu);
});

test("stateKey guidance explains reuse, separation, scope, and supersession consequence", () => {
  const text = loadPrompts().state_key_parameter_description;
  assert.match(text, /Good:/u);
  assert.match(text, /Bad:/u);
  assert.match(text, /Reuse the key when the new value makes the old value no longer current/u);
  assert.match(text, /different keys when both values can remain true/u);
  assert.match(text, /canonical scope/u);
  assert.match(text, /automatically supersedes/u);
  assert.match(text, /incorrectly retire/u);
});

test("memory policy makes model-mediated durable capture proactive but attributable", () => {
  const text = loadPrompts().memory_policy;
  assert.match(text, /Without waiting to be asked/u);
  assert.match(text, /facts, preferences, constraints, decisions/u);
  assert.match(text, /ask the user if scope, attribution, or durability is ambiguous/u);
  assert.match(text, /Leave out secrets/u);
  assert.match(text, /anything already stored/u);
});

test("ongoing work has a current-state protocol separate from durable memory", () => {
  const text = loadPrompts().memory_policy;
  assert.match(text, /multi-step work/u);
  assert.match(text, /working_state/u);
  assert.match(text, /nmg_state/u);
  assert.match(text, /space=ag/u);
  assert.doesNotMatch(text, /working_state through nmg_lab/u);
  assert.match(text, /meaningful milestones/u);
  assert.match(text, /verified completion/u);
  assert.match(text, /daemon restart/u);
  assert.match(text, /repository or shared task references/u);
});

test("tool descriptions are neutral: they state capability, not when to call", () => {
  const prompts = loadPrompts();
  for (const key of [
    "search_description",
    "get_description",
    "remember_description",
    "board_description",
    "state_description",
    "reason_description",
  ] as const) {
    const text = prompts[key];
    assert.doesNotMatch(text, /\buse when\b/i, `${key} must not advise when to call`);
    assert.doesNotMatch(text, /\bdo not use\b/i, `${key} must not advise when not to call`);
    assert.doesNotMatch(
      text,
      /personalized answer/i,
      `${key} must not bias toward personalization`,
    );
    assert.doesNotMatch(text, /benchmark/i, `${key} must not reference the benchmark`);
  }
});

test("memory policy stops repeated searches for live-source facts", () => {
  const prompts = loadPrompts();
  assert.match(prompts.memory_policy, /historical memory, not a live code\/file\/web source/u);
  assert.match(prompts.memory_policy, /after one deliberate search and `nmg_get`/u);
  assert.match(prompts.memory_policy, /stop rephrasing/u);
});

test("memory policy blends cues heuristically and anticipates recurring follow-up habits", () => {
  const text = loadPrompts().memory_policy;
  assert.match(text, /quiet background context/u);
  assert.match(text, /let unrelated cues pass quietly/u);
  assert.match(text, /appropriate for that audience/u);
  assert.match(text, /user's present intent lead/u);
  assert.match(text, /\[follow-up M\/N sess\]/u);
  assert.match(text, /condition or context where a preference applies/u);
  assert.match(text, /distinguishing lasting commitments from passing remarks/u);
  assert.match(text, /"profile": "user"/u);
  assert.match(text, /grow organically/u);
  assert.match(text, /recallTriggers/u);
});

test("memory policy exposes the independently verified claim-outcome boundary", () => {
  const text = loadPrompts().memory_policy;
  assert.match(text, /nmg_remember action=claim_outcome/u);
  assert.match(text, /exact current-session user message or successful tool result/u);
  assert.match(text, /independently supports or contradicts/u);
  assert.match(text, /skip the call/u);
  assert.match(text, /Retrieval, answer reuse, task completion/u);
  assert.match(text, /silence, or lack of correction are never claim evidence/u);
});

test("shared recall feedback names its graph once without weakening attribution or safety", () => {
  const template = loadPrompts().recall_feedback_affordance;
  const graphId = "f73c88d7-2b4a-46ce-b0a3-f8324cbf1bb9";
  const text = renderDisclosure(template, { graph_id: graphId });
  assert.equal([...template.matchAll(/\{graph_id\}/gu)].length, 1);
  assert.equal(text.split(graphId).length - 1, 1);
  assert.ok(text.includes(`nmg_remember action=feedback with activeGraphId=${graphId}`));
  assert.match(text, /helped, went unused, or misled your work/u);
  assert.match(text, /you may rate it/u);
  for (const label of [
    "evidenceSufficient",
    "expansionUseful",
    "excessiveNoise",
    "noMemoryNeeded",
    "taskSuccess",
    "userCorrection",
  ]) {
    assert.ok(text.includes(label), `${label} remains available`);
  }
  assert.match(text, /only labels you can genuinely judge/u);
  assert.match(text, /Skip the call rather than guessing any label/u);
});

test("claim-outcome reminder is advisory and keeps the exact evidence boundary", () => {
  const text = loadPrompts().shadow_claim_outcome_nudge;
  assert.match(text, /\{memory_ids\}/u);
  assert.match(text, /user's new message or a successful tool result/u);
  assert.match(text, /clearly and independently supports or contradicts/u);
  assert.match(text, /claimOutcomeSource=user/u);
  assert.match(text, /verbatim evidence excerpt/u);
  assert.match(text, /Otherwise leave it uncalled/u);
  assert.match(text, /failed tool output aren't claim evidence/u);
});

test("disclosures keep placeholders for runtime substitution", () => {
  const prompts = loadPrompts();
  assert.doesNotMatch(prompts.search_disclosure, /\{count\}|\{next_step\}|\{forget_hint\}/);
  assert.doesNotMatch(prompts.search_disclosure_metadata, /\{count\}/);
  assert.match(prompts.search_disclosure_metadata, /\{next_step\}/);
  assert.doesNotMatch(prompts.get_disclosure, /\{count\}/);
  assert.match(prompts.get_disclosure, /NMG selected evidence:/u);
  assert.match(prompts.get_disclosure_metadata, /\{count\}/);
  assert.match(prompts.get_disclosure_metadata, /\{next_step\}/);
});

test("short disclosure guidance keeps exact reads, folding, and withdrawal boundaries", () => {
  const prompts = loadPrompts();
  assert.match(prompts.get_disclosure, /Saved records; SOURCE=original evidence when different/u);
  assert.match(prompts.get_hint, /nmg_get/u);
  assert.match(prompts.get_hint, /selected IDs and activeGraphId/u);
  assert.match(prompts.get_hint, /full records and source evidence/u);
  assert.match(prompts.deferred_hint, /If needed/u);
  assert.match(prompts.deferred_hint, /deferred IDs once/u);
  assert.match(prompts.deferred_hint, /no need to repeat nmg_search/u);
  assert.match(prompts.forget_hint, /\[forget\].*withdrawn content/u);
  assert.match(prompts.forget_hint, /do not rely on it/u);
});

test("multi-query guidance leaves query generation to the Agent", () => {
  const text = loadPrompts().search_queries_parameter_description;
  assert.match(text, /Agent-generated/u);
  assert.match(text, /query decomposition/u);
  assert.match(text, /HyDE/u);
  assert.match(text, /NMG does not generate/u);
});

test("renderDisclosure substitutes placeholders and drops emptied lines", () => {
  const template = "NMG results: {count}\n{next_step}\n{forget_hint}\n- data";
  // Callers pass every known placeholder; absent values are passed as empty strings
  // so their lines are dropped.
  const rendered = renderDisclosure(template, {
    count: "3",
    next_step: "Use nmg_get now.",
    forget_hint: "",
  });
  assert.equal(rendered, "NMG results: 3\nUse nmg_get now.\n- data");
});

test("renderDisclosure leaves unknown placeholders untouched", () => {
  const rendered = renderDisclosure("{count} items {unknown}", { count: "2" });
  assert.equal(rendered, "2 items {unknown}");
});
