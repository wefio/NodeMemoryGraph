import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../..");
const sourcePath = resolve(root, "src/surface/prompts/nmg-prompts.yaml");
const outputPath = resolve(root, "src/surface/prompts/nmg-prompts.generated.ts");
const prompts = parse(readFileSync(sourcePath, "utf8")) as Record<string, string>;
const generated = `// Generated from nmg-prompts.yaml by scripts/build/generate-prompts.ts. Do not edit.
export const GENERATED_NMG_PROMPTS = ${JSON.stringify(prompts, null, 2)} as const;
`;

if (process.argv.includes("--check")) {
  const current = readFileSync(outputPath, "utf8");
  if (current !== generated) {
    console.error(
      "src/surface/prompts/nmg-prompts.generated.ts is stale; run npm run prompts:generate",
    );
    process.exitCode = 1;
  }
} else {
  writeFileSync(outputPath, generated, "utf8");
}
