import { boundary } from "./boundaries.ts";

export const recallWaits = [
  0,
  ...boundary(1_000, {
    neighbors: [-1, 1],
    domain: "nonnegative-int",
    label: "recall wait",
    unit: "ms",
  }).map(({ value }) => value),
];

export function firstResponseClock() {
  let now = 0,
    ids = 0;
  return {
    clock: {
      now: () => now,
      wall: () => new Date(now).toISOString(),
      id: () => `trace-${++ids}`,
    },
    advance: (ms: number) => {
      now += ms;
    },
    ids: () => ids,
  };
}
