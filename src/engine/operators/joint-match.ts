import { computeHypergraphBonus, type HypergraphMode } from "./hypergraph-joint.ts";
import type { TurnRuns } from "./match-response.ts";
import { getRerankCandidateIndex, type RerankContext } from "./rerank-types.ts";

type Relation = "turn" | "session" | "day" | "mixed";
export type JointPlacement = "match" | "readout";
export type JointMode = "pair" | "triple" | "bridge" | HypergraphMode;
export type JointMatch = {
  relation: Relation;
  mode: JointMode;
  placement?: JointPlacement;
  weight?: number;
};
export type Supports = readonly (readonly number[] | undefined)[];
type Edge = readonly number[];

const VALID_RELATIONS = new Set<string>(["turn", "session", "day", "mixed"]);
const VALID_MODES = new Set<string>([
  "pair",
  "triple",
  "bridge",
  "gap_idf",
  "bipartite_bridge",
  "gap_bridge",
  "sparse_bridge",
]);

function isHypergraphMode(mode: JointMode): mode is HypergraphMode {
  return (
    mode === "gap_idf" ||
    mode === "bipartite_bridge" ||
    mode === "gap_bridge" ||
    mode === "sparse_bridge"
  );
}

function resolveJointWeight(weight: unknown): number | undefined {
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) return undefined;
  return Math.min(2, weight);
}

export function jointParams(params: Readonly<Record<string, unknown>>): JointMatch | undefined {
  const { relation, mode, placement, weight } = params;
  if (typeof relation !== "string" || !VALID_RELATIONS.has(relation)) return;
  if (typeof mode !== "string" || !VALID_MODES.has(mode)) return;
  if (placement !== undefined && placement !== "match" && placement !== "readout") return;
  const resolvedWeight = resolveJointWeight(weight);
  return {
    relation: relation as Relation,
    mode: mode as JointMode,
    ...(placement !== undefined ? { placement } : {}),
    ...(resolvedWeight !== undefined ? { weight: resolvedWeight } : {}),
  };
}

function* nearby(turns: TurnRuns) {
  for (const run of turns.runs) {
    if (run.length === 2) yield run.map((x) => x.index);
    for (let i = 2; i < run.length; i++)
      yield [run[i - 2]!.index, run[i - 1]!.index, run[i]!.index];
  }
}

function* keyed(keys: readonly (string | null | undefined)[]) {
  const groups = new Map<string, number[]>();
  keys.forEach((key, i) => {
    if (!key) return;
    const group = groups.get(key) ?? [];
    group.push(i);
    groups.set(key, group);
  });
  for (const group of groups.values()) if (group.length > 1) yield group;
}

export function* jointEdges({ candidates }: RerankContext, turns: TurnRuns, relation: Relation) {
  if (relation === "turn" || relation === "mixed") yield* nearby(turns);
  if (relation === "session") yield* keyed(candidates.map((c) => c.sessionId));
  if (relation === "day" || relation === "mixed") {
    const days = getRerankCandidateIndex(candidates).eventDays();
    yield* keyed(candidates.map((c) => days.get(c.id)));
  }
  if (relation !== "mixed") return;
  yield* keyed(candidates.map((c) => c.evidenceId));
  const index = new Map(candidates.map((c, i) => [c.id, i]));
  for (const [i, c] of candidates.entries()) {
    if (!c.relatedMemoryIds?.length) continue;
    const edge = new Set([i]);
    for (const id of c.relatedMemoryIds) {
      const j = index.get(id);
      if (j !== undefined) edge.add(j);
    }
    if (edge.size > 1) yield [...edge];
  }
}

type Stats = {
  edges: number;
  members: number;
  admitted: number;
  pairs: number;
  termVisits: number;
  donorEdges: number;
  coVisits: number;
};

function gather(
  rows: Supports,
  edge: Edge,
  freq: Float64Array,
  touched: number[],
  strong: Float64Array | undefined,
  z: Float64Array,
) {
  let total = 0,
    active = 0,
    weighted = 0;
  for (const i of edge) {
    const terms = rows[i];
    if (!terms?.length) continue;
    active++;
    total += terms.length;
    const gate = z[i]! >= 1;
    for (const t of terms) {
      if (!freq[t]) touched.push(t);
      freq[t] = freq[t]! + 1;
      if (strong && gate) {
        strong[t] = strong[t]! + 1;
        weighted++;
      }
    }
  }
  return { total, active, weighted };
}

function project(
  edge: Edge,
  rows: Supports,
  freq: Float64Array,
  total: number,
  out: Float64Array,
  bridge?: { z: Float64Array; anchors: number; strong: Float64Array; weighted: number },
) {
  for (const i of edge) {
    const own = rows[i];
    if (!own) continue;
    let missing = total,
      overlap = bridge?.weighted ?? 0;
    for (const b of own) {
      missing -= freq[b]!;
      if (bridge) overlap -= bridge.strong[b]!;
    }
    // Remove the recipient and the lexical donor from semantic witnesses.
    const witnesses = bridge
      ? missing * (bridge.anchors - Number(bridge.z[i]! >= 1)) - overlap
      : missing;
    const mass = (own.length * witnesses) / ((edge.length - 1) * (bridge ? edge.length - 2 : 1));
    out[i] = Math.max(out[i]!, mass / (1 + mass));
  }
}

function triplesByDonor(
  edge: Edge,
  rows: Supports,
  freq: Float64Array,
  total: number,
  out: Float64Array,
) {
  let visits = 0;
  for (const i of edge) {
    const own = rows[i];
    if (!own?.length) continue;
    const seen = new Set(own);
    let missed = total,
      excluded = 0;
    for (const b of own) missed -= freq[b]!;
    if (missed < 2) continue;
    for (const j of edge) {
      let degree = 0;
      for (const b of rows[j] ?? []) {
        visits++;
        if (seen.has(b)) continue;
        excluded += freq[b]!;
        degree++;
      }
      excluded += degree * degree;
    }
    updateTriple(edge, out, i, own.length, missed, excluded);
  }
  return visits;
}

function updateTriple(
  edge: Edge,
  out: Float64Array,
  i: number,
  n: number,
  missed: number,
  excluded: number,
) {
  const witnesses = missed * missed - excluded + missed;
  const mass = (n * witnesses) / ((edge.length - 1) * (edge.length - 2));
  out[i] = Math.max(out[i]!, mass / (1 + mass));
}

// For missed axes, subtract equal-axis and equal-donor assignments. The
// intersection of these two exclusions is exactly the missing mass.
function projectTriple(
  edge: Edge,
  rows: Supports,
  freq: Float64Array,
  total: number,
  out: Float64Array,
) {
  const co = new Map<number, Map<number, number>>();
  const degree = new Map<number, number>();
  let squared = 0,
    visits = 0;
  for (const j of edge) {
    const terms = rows[j];
    if (!terms) continue;
    visits += terms.length ** 2;
    squared += terms.length ** 2;
    for (const b of terms) {
      const counts = co.get(b) ?? new Map<number, number>();
      if (!co.has(b)) squared += freq[b]! ** 2;
      degree.set(b, (degree.get(b) ?? 0) + terms.length);
      for (const c of terms) counts.set(c, (counts.get(c) ?? 0) + 1);
      co.set(b, counts);
    }
  }
  for (const i of edge) {
    const terms = rows[i];
    if (!terms) continue;
    let missed = total,
      excluded = squared;
    for (const b of terms) {
      missed -= freq[b]!;
      excluded -= freq[b]! ** 2 + 2 * degree.get(b)!;
      const counts = co.get(b)!;
      for (const c of terms) excluded += counts.get(c)! ?? 0;
    }
    updateTriple(edge, out, i, terms.length, missed, excluded);
  }
  return 2 * visits;
}

export function contractEdges(
  rows: Supports,
  width: number,
  edges: Iterable<Edge>,
  mode: "pair" | "triple" | "bridge",
  z: Float64Array,
  count?: (k: string, n: number) => void,
) {
  const out = new Float64Array(rows.length);
  const freq = new Float64Array(width);
  const strong = mode === "bridge" ? new Float64Array(width) : undefined;
  const stats: Stats = {
    edges: 0,
    members: 0,
    donorEdges: 0,
    admitted: 0,
    pairs: 0,
    termVisits: 0,
    coVisits: 0,
  };
  const touched: number[] = [];
  for (const edge of edges) {
    stats.edges++;
    stats.members += edge.length;
    stats.pairs += edge.length * (edge.length - 1);
    if (edge.length < (mode === "pair" ? 2 : 3)) continue;
    const anchors = strong ? edge.reduce((n, i) => n + Number(z[i]! >= 1), 0) : 0;
    if (strong && !anchors) continue;
    evaluateEdge(edge, anchors);
    for (const t of touched) {
      freq[t] = 0;
      if (strong) strong[t] = 0;
    }
    touched.length = 0;
  }
  function evaluateEdge(edge: Edge, anchors: number) {
    const { total, active, weighted } = gather(rows, edge, freq, touched, strong, z);
    stats.termVisits += total;
    const required = mode === "triple" ? 3 : 2;
    if (active >= required && touched.length >= required) {
      stats.admitted++;
      if (mode === "triple") {
        // Cap quadratic working storage. A narrow edge can instead eliminate
        // donor rows directly with the same inclusion-exclusion counts.
        const byDonor = touched.length > 128 || touched.length > edge.length;
        if (byDonor) stats.donorEdges++;
        stats.coVisits += (byDonor ? triplesByDonor : projectTriple)(edge, rows, freq, total, out);
      } else {
        stats.termVisits += total;
        project(
          edge,
          rows,
          freq,
          total,
          out,
          strong ? { z, anchors, strong, weighted } : undefined,
        );
      }
    }
  }
  if (count) for (const [k, v] of Object.entries(stats)) count("joint." + k, v);
  return out;
}

export interface JointHypergraphContext {
  readonly normalizedStatements: readonly string[];
  readonly queryText: string;
  readonly zF0: Float64Array;
  readonly topoBTidf: Float64Array;
}

export function computeJointResponse(
  context: RerankContext,
  turns: TurnRuns,
  joint: JointMatch,
  rows: number[][],
  width: number,
  zVec: Float64Array,
  hypergraph?: JointHypergraphContext,
): Float64Array {
  if (isHypergraphMode(joint.mode)) {
    const empty = new Float64Array(rows.length);
    return hypergraph
      ? computeHypergraphBonus(
          joint.mode,
          context,
          jointEdges(context, turns, joint.relation),
          rows,
          width,
          hypergraph.normalizedStatements,
          hypergraph.queryText,
          hypergraph.zF0,
          zVec,
          hypergraph.topoBTidf,
          joint.weight ?? 1,
        )
      : empty;
  }
  if (joint.mode !== "bridge")
    for (let i = 0; i < rows.length; i++) if (zVec[i]! >= 1) (rows[i] ??= []).push(width);
  const response = contractEdges(
    rows,
    width + 1,
    jointEdges(context, turns, joint.relation),
    joint.mode,
    zVec,
    context.trace?.count,
  );
  const weight = joint.weight ?? 1;
  let lifted = 0;
  for (let i = 0; i < response.length; i++) {
    const value = response[i]! * weight;
    response[i] = value;
    if (value > 0) lifted++;
  }
  context.trace?.count?.("jointLifted", lifted);
  return response;
}

export function boostJoint(
  context: RerankContext,
  turns: TurnRuns,
  joint: JointMatch,
  rows: number[][],
  width: number,
  zVec: Float64Array,
  zF0: Float64Array,
) {
  const response = computeJointResponse(context, turns, joint, rows, width, zVec);
  for (let i = 0; i < rows.length; i++) {
    if (response[i]! > 0) zF0[i] = zF0[i]! + response[i]!;
  }
}
