export const ACTIONS = ["stop", "neighbor", "propagate", "follow"] as const;
export type Action = (typeof ACTIONS)[number];
export type Features = Readonly<Record<string, number>>;
type Values = Partial<Record<Action, number>>;

export interface TrainingState {
  readonly features: Features;
  readonly values: Values & { stop: number };
}

export type PolicyTree =
  | { readonly preferences: readonly Action[] }
  | {
      readonly feature: string;
      readonly threshold: number;
      readonly left: PolicyTree;
      readonly right: PolicyTree;
    };

function preference(states: readonly TrainingState[]) {
  const scores = ACTIONS.map((action) => ({
    action,
    value: states.reduce((sum, { values }) => sum + (values[action] ?? values.stop), 0),
  })).sort((a, b) => b.value - a.value);
  return { preferences: scores.map(({ action }) => action), value: scores[0]!.value };
}

// An unavailable action falls back to stop. Grouping by action mask gives each
// tree a fixed vocabulary of legal actions and keeps training and inference aligned.
export function actionMask(legal: readonly Action[]): string {
  return ACTIONS.filter((action) => legal.includes(action)).join("/");
}

export function fitPolicyTree(states: readonly TrainingState[], maxDepth = 4): PolicyTree {
  const leaf = preference(states);
  if (maxDepth === 0 || states.length < 16) return { preferences: leaf.preferences };
  const split = bestSplit(states, leaf.value);
  if (!split) return { preferences: leaf.preferences };
  return {
    feature: split.feature,
    threshold: split.threshold,
    left: fitPolicyTree(split.left, maxDepth - 1),
    right: fitPolicyTree(split.right, maxDepth - 1),
  };
}

function bestSplit(states: readonly TrainingState[], baseline: number) {
  let best:
    | { feature: string; threshold: number; left: TrainingState[]; right: TrainingState[] }
    | undefined;
  for (const feature of Object.keys(states[0]!.features)) {
    const values = [...new Set(states.map(({ features }) => features[feature]!))].sort(
      (a, b) => a - b,
    );
    for (const [index, lo] of values.slice(0, -1).entries()) {
      const threshold = (lo + values[index + 1]!) / 2;
      const left = states.filter(({ features }) => features[feature]! <= threshold);
      const right = states.filter(({ features }) => features[feature]! > threshold);
      if (left.length < 8 || right.length < 8) continue;
      const value = preference(left).value + preference(right).value;
      if (value - baseline < 1e-8) continue;
      baseline = value;
      best = { feature, threshold, left, right };
    }
  }
  return best;
}

export function predictAction(
  tree: PolicyTree,
  features: Features,
  legal: readonly Action[],
): Action {
  if ("preferences" in tree)
    return tree.preferences.find((action) => legal.includes(action)) ?? "stop";
  const child = features[tree.feature]! <= tree.threshold ? tree.left : tree.right;
  return predictAction(child, features, legal);
}
