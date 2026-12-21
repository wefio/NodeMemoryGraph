import {
  ComputeRegistry,
  INPUT_NODE_ID,
  evaluateSyncComputeGraph,
  type ComputeGraphSpec,
} from "../../compute/compute-graph.ts";
import { MAX_RECALL_TRIGGER_CHARACTERS } from "../../scheduler/orchestration/recall-triggers.ts";
import type { MemoryMarker } from "../../engine/types.ts";

export type MemoryControlMode = "incognito" | "forget" | "withhold";

export interface PreprocessedHttpMessage {
  readonly memoryType: "event" | "constraint" | "preference";
  readonly controlMode?: MemoryControlMode;
  readonly markers: readonly MemoryMarker[];
  readonly recallTriggers: readonly string[];
}

const IMPERATIVE_LEAD =
  "(?:^|[.!?\\n;]\\s*)(?:(?:hey|also|actually),?\\s+)?(?:(?:please|kindly|could you(?: please)?|can you(?: please)?|would you(?: please)?)\\s+)?";
const WITHHOLD_EN_RE = new RegExp(
  `${IMPERATIVE_LEAD}(?:(?:don't|do not|stop)\\s+(?:mention(?:ing)?|us(?:e|ing)|bring(?:ing)? up|referenc(?:e|ing))|ignore)\\s+(?:all\\s+(?:my\\s+)?)?(?:about\\s+|regarding\\s+|that\\s+)?([^.!?\\n;]{2,100}?)\\s+(?:for now|right now|temporarily|in this session|this time)\\b`,
  "iu",
);
const WITHHOLD_ZH_RE =
  /(?:^|[。！？\n；]\s*)(?:请|麻烦(?:你)?|帮我)?(?:暂时别提|先别用|这次别用|先忽略|暂时忽略)\s*([^。！？\n]{2,80})/u;
const INCOGNITO_EN_RE = new RegExp(
  `${IMPERATIVE_LEAD}(?:(?:don't|do not)\\s+(?:remember|save|record|store)|off the record|keep this private)\\s*(?:that\\s+|about\\s+|regarding\\s+|this\\s+)?([^.!?\\n;]{0,100})`,
  "iu",
);
const INCOGNITO_ZH_RE =
  /(?:^|[。！？\n；]\s*)(?:请|麻烦(?:你)?|帮我)?(?:别记住|不要记住|不要保存|别存|别记录)\s*([^。！？\n]{0,80})/u;
const FORGET_VERB_EN_RE = new RegExp(
  `${IMPERATIVE_LEAD}(?:forget|disregard)\\s+(?:all\\s+(?:my\\s+)?)?(?:about\\s+|regarding\\s+|that\\s+)?([^.!?\\n;]{3,100})`,
  "iu",
);
const FORGET_ERASE_EN_RE = new RegExp(
  `${IMPERATIVE_LEAD}(?:erase|delete|remove)\\s+((?:my\\s+|that\\s+i\\s+|all\\s+(?:of\\s+)?my\\s+|the\\s+detail\\s+about\\s+me\\s+|anything\\s+about\\s+me\\s+)[^.!?\\n;]{2,100}|[^.!?\\n;]{2,100}?\\s+from\\s+(?:your\\s+)?memory)`,
  "iu",
);
const FORGET_STOP_EN_RE = new RegExp(
  `${IMPERATIVE_LEAD}(?:don't|do not|stop)\\s+(?:keep(?:ing)?|mention(?:ing)?|us(?:e|ing))\\s+(?:all\\s+(?:my\\s+)?)?(?:about\\s+|regarding\\s+|that\\s+)?([^.!?\\n;]{3,100})`,
  "iu",
);
const FORGET_ZH_RE =
  /(?:^|[。！？\n；]\s*)(?:请|麻烦(?:你)?|帮我)?(?:忘记|忘掉|删除关于)\s*([^。！？\n]{2,80})/u;
const FORGET_LEAD_RE = /^(?:that\s+i\s+|i\s+|my\s+|about\s+|regarding\s+)/iu;
const FORGET_VERB_RE =
  /^(?:frequently|occasionally|often|regularly|usually|sometimes|daily)?\s*(?:enjoy|like|love|prefer|appreciate|play|visit|follow|cook|attend|favor|favour|collect|practice|avoid|have|am|was|used to)\s+/iu;
const REPLACE_EN_RE =
  /\b(?:instead of|rather than|switched from|changed from|moved from|used to (?:like|love|prefer|enjoy|live in|work as))\s+([^,.;!?\n]{3,60}?)(?:,\s*|\s+(?:to|but now|now|i now|i prefer|i like|i love|i enjoy)\s+)([^.!?\n;]{3,80})/iu;
const PREF_EN_RE =
  /\b(?:i(?:'ve been|\s+have been|\s+(?:really|strongly|usually|always|often|occasionally|regularly|daily|secretly|actively))?\s+(?:prefer|love|like|enjoy|hate|dislike|avoid|can't stand|am allergic to|am passionate about|am interested in|work as|live in|practice|collect|play|cook|bake|keep|tend to|favor|favour|browse|listen to|dealing with|coping with)|my\s+(?:favorite|favourite|preference|goal|hobby|allergy|passion|routine|style))\s+([^.!?\n;,]{3,60}?)(?=\s*(?:[,.!?\n;]|\b(?:and|but|because|so)\s+i\b|$))/giu;

const MAX_EXTRACTED_TRIGGERS = 6;
const MAX_PREF_MARKERS = 3;

function clipTrigger(raw: string): string {
  const clean = raw
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[,:;-]+$/u, "")
    .trim();
  return clean.length <= MAX_RECALL_TRIGGER_CHARACTERS
    ? clean
    : clean.slice(0, MAX_RECALL_TRIGGER_CHARACTERS).trim();
}

function addTrigger(out: string[], seen: Set<string>, raw: string): void {
  const trigger = clipTrigger(raw);
  if (trigger.length < 3) return;
  const key = trigger.toLocaleLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  out.push(trigger);
}

function normalizeForgetTopic(raw: string): string {
  let stripped = raw.replace(/\s+/gu, " ").trim();
  for (let i = 0; i < 3; i += 1) {
    const next = stripped.replace(FORGET_LEAD_RE, "").replace(FORGET_VERB_RE, "").trim();
    if (next === stripped) break;
    stripped = next;
  }
  return clipTrigger(stripped || raw);
}

function pushDirective(
  kind: "incognito_directive" | "forget_directive" | "withhold_directive",
  rawGroup: string,
  markers: MemoryMarker[],
  triggers: string[],
  seen: Set<string>,
): void {
  const rawTopic = clipTrigger(rawGroup);
  const topic = rawTopic ? normalizeForgetTopic(rawTopic) : "";
  markers.push({
    kind,
    attributes: topic
      ? { topic, ...(rawTopic && rawTopic !== topic ? { raw_topic: rawTopic } : {}) }
      : undefined,
  });
  if (topic) addTrigger(triggers, seen, topic);
  if (rawTopic) addTrigger(triggers, seen, rawTopic);
}

function applyControlDirective(
  text: string,
  markers: MemoryMarker[],
  triggers: string[],
  seen: Set<string>,
): MemoryControlMode | undefined {
  const withhold = WITHHOLD_EN_RE.exec(text) ?? WITHHOLD_ZH_RE.exec(text);
  if (withhold) {
    pushDirective("withhold_directive", withhold[1] ?? "", markers, triggers, seen);
    return "withhold";
  }
  const incognito = INCOGNITO_EN_RE.exec(text) ?? INCOGNITO_ZH_RE.exec(text);
  if (incognito) {
    pushDirective("incognito_directive", incognito[1] ?? "", markers, triggers, seen);
    return "incognito";
  }
  const forgetMatch =
    FORGET_VERB_EN_RE.exec(text) ??
    FORGET_ERASE_EN_RE.exec(text) ??
    FORGET_STOP_EN_RE.exec(text) ??
    FORGET_ZH_RE.exec(text);
  if (!forgetMatch) return undefined;
  pushDirective("forget_directive", forgetMatch[1]!, markers, triggers, seen);
  return "forget";
}

function applyPreferenceMatches(
  text: string,
  hasForget: boolean,
  markers: MemoryMarker[],
  triggers: string[],
  seen: Set<string>,
): boolean {
  let found = false;
  const replaceMatch = REPLACE_EN_RE.exec(text);
  if (replaceMatch && !hasForget) {
    found = true;
    const replaced = clipTrigger(replaceMatch[1]!);
    const current = clipTrigger(replaceMatch[2]!);
    markers.push({ kind: "preference_update", attributes: { replaced, current } });
    addTrigger(triggers, seen, current);
    addTrigger(triggers, seen, replaced);
  }
  let prefMarkers = 0;
  for (const match of text.matchAll(PREF_EN_RE)) {
    found = true;
    if (!hasForget && prefMarkers < MAX_PREF_MARKERS) {
      markers.push({ kind: "persona_preference", attributes: { summary: clipTrigger(match[0]) } });
      prefMarkers += 1;
    }
    if (triggers.length >= MAX_EXTRACTED_TRIGGERS) continue;
    addTrigger(triggers, seen, match[0]);
    if (match[1] && triggers.length < MAX_EXTRACTED_TRIGGERS) addTrigger(triggers, seen, match[1]);
  }
  return found;
}

interface WritePreprocessInput {
  readonly role: "user" | "assistant";
  readonly text: string;
}

interface ForgetStageState extends WritePreprocessInput {
  readonly active: boolean;
  readonly hasForget: boolean;
  readonly controlMode?: MemoryControlMode;
  readonly markers: MemoryMarker[];
  readonly triggers: string[];
  readonly seen: Set<string>;
}

interface PreferenceStageState extends ForgetStageState {
  readonly hasPref: boolean;
}

function buildWritePreprocessRegistry(): ComputeRegistry<unknown> {
  const registry = new ComputeRegistry<unknown>();
  const pureMeta = {
    version: "1.0.0",
    effect: "pure" as const,
    contract: "memory.write_preprocess",
    cacheable: true,
    parallelSafe: true,
    resources: { execution: "sync" as const, backend: "js" as const },
  };

  registry.register(
    "extract_forget_directive",
    (inputs): ForgetStageState => {
      const req = inputs.default as WritePreprocessInput;
      if (req.role !== "user" || !req.text.trim()) {
        return {
          ...req,
          active: false,
          hasForget: false,
          markers: [],
          triggers: [],
          seen: new Set(),
        };
      }
      const markers: MemoryMarker[] = [];
      const triggers: string[] = [];
      const seen = new Set<string>();
      const controlMode = applyControlDirective(req.text, markers, triggers, seen);
      return {
        ...req,
        active: true,
        hasForget: controlMode === "forget",
        controlMode,
        markers,
        triggers,
        seen,
      };
    },
    pureMeta,
  );

  registry.register(
    "extract_preference_signals",
    (inputs): PreferenceStageState => {
      const state = inputs.default as ForgetStageState;
      if (!state.active) return { ...state, hasPref: false };
      const markers = [...state.markers];
      const triggers = [...state.triggers];
      const seen = new Set(state.seen);
      const hasPref = applyPreferenceMatches(state.text, state.hasForget, markers, triggers, seen);
      return { ...state, markers, triggers, seen, hasPref };
    },
    pureMeta,
  );

  registry.register(
    "classify_turn_type",
    (inputs): PreprocessedHttpMessage => {
      const state = inputs.default as PreferenceStageState;
      if (!state.active) return { memoryType: "event", markers: [], recallTriggers: [] };
      const isConstraint = state.hasForget || state.controlMode === "incognito";
      const memoryType = isConstraint ? "constraint" : state.hasPref ? "preference" : "event";
      return {
        memoryType,
        ...(state.controlMode ? { controlMode: state.controlMode } : {}),
        markers: state.markers,
        recallTriggers: state.triggers,
      };
    },
    pureMeta,
  );

  return registry;
}

export const HTTP_WRITE_PREPROCESS_REGISTRY = buildWritePreprocessRegistry();

export const DEFAULT_HTTP_WRITE_PREPROCESS_GRAPH: ComputeGraphSpec = {
  id: "http-write-preprocess-v1",
  nodes: [
    { id: "forget", op: "extract_forget_directive", contract: "memory.write_preprocess" },
    { id: "prefs", op: "extract_preference_signals", contract: "memory.write_preprocess" },
    { id: "classify", op: "classify_turn_type", contract: "memory.write_preprocess" },
  ],
  edges: [
    { from: INPUT_NODE_ID, to: "forget" },
    { from: "forget", to: "prefs" },
    { from: "prefs", to: "classify" },
  ],
  output: "classify",
};

/**
 * Lightweight deterministic write preprocessor for HTTP conversation turns.
 * Extracts explicit forget directives, same-turn replacements, and first-person preferences.
 */
export function preprocessHttpMessage(
  role: "user" | "assistant",
  text: string,
  graph: ComputeGraphSpec = DEFAULT_HTTP_WRITE_PREPROCESS_GRAPH,
): PreprocessedHttpMessage {
  return evaluateSyncComputeGraph<WritePreprocessInput, PreprocessedHttpMessage, unknown>(
    graph,
    HTTP_WRITE_PREPROCESS_REGISTRY,
    { role, text },
    {},
  );
}
