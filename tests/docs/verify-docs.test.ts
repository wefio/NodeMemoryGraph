import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import test from "node:test";

import { verifyDocumentation } from "../../scripts/check/verify-docs.mts";

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "nmg-docs-"));
  const files: Record<string, string> = {
    "README.md": "# Project\n\n[中文](README.zh-CN.md)\n",
    "README.zh-CN.md": "# 项目\n\n[English](README.md)\n",
    "docs/README.md": "# Docs\n\n[中文](README.zh-CN.md)\n",
    "docs/README.zh-CN.md": "# 文档\n\n[English](README.md)\n",
    "docs/decisions/README.md": "# Decisions\n\n[中文](README.zh-CN.md)\n",
    "docs/decisions/README.zh-CN.md": "# 决策\n\n[English](README.md)\n",
    "docs/postmortem/README.md": "# Post-mortems\n\n[中文](README.zh-CN.md)\n",
    "docs/postmortem/README.zh-CN.md": "# 事故复盘\n\n[English](README.md)\n",
    "docs/design/documentation-governance.md": "# Governance\n\nContent.\n",
    "docs/design/ooo-execution-bootstrap.md": "# Execution\n\nContent.\n",
    "skills/doc-maintenance/references/reader-review.md": "# Review\n\nContent.\n",
  };
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

test("new nested active designs inherit structural hygiene without registration", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "docs/design/new-topic"), { recursive: true });
  writeFileSync(
    join(root, "docs/design/new-topic/contract.md"),
    "# Contract\n\n## Missing conditions\n",
  );
  assert.ok(
    verifyDocumentation(root).errors.some((error) =>
      error.includes("new-topic/contract.md: empty section"),
    ),
  );
});

test("new Skill entries and references inherit structural hygiene", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "skills/new-topic/references"), { recursive: true });
  writeFileSync(
    join(root, "skills/new-topic/SKILL.md"),
    "---\nname: new-topic\ndescription: Workflow.\n---\n# Topic\n\n## Empty\n",
  );
  writeFileSync(
    join(root, "skills/new-topic/references/recovery.md"),
    "# Recovery\n\n## Retry\n\nFirst.\n\n## Retry\n\nSecond.\n",
  );
  const errors = verifyDocumentation(root).errors;
  assert.ok(errors.some((error) => error.includes("skills/new-topic/SKILL.md: empty section")));
  assert.ok(errors.some((error) => error.includes("references/recovery.md: duplicate sibling")));
});

test("archived designs and raw experiments keep their separate hygiene roles", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "docs/design/archived"), { recursive: true });
  mkdirSync(join(root, "docs/experiments"), { recursive: true });
  writeFileSync(
    join(root, "docs/design/archived/old.md"),
    "# Old\n\n**Status:** superseded\n**Superseded by:** [Current](../documentation-governance.md)\n\n## Empty\n",
  );
  writeFileSync(join(root, "docs/experiments/raw-2026-10-15.md"), "# Evidence\n\n## Empty\n");
  assert.deepEqual(verifyDocumentation(root).errors, []);
});

test("active designs accept the exact 15000-byte boundary", () => {
  const root = fixture();
  const header = "# Design\n\n";
  writeFileSync(
    join(root, "docs/design/boundary.md"),
    header + "x".repeat(15000 - Buffer.byteLength(header)),
  );
  assert.deepEqual(verifyDocumentation(root).errors, []);
});

test("active designs reject 15001 bytes without a per-file registration", () => {
  const root = fixture();
  const header = "# Design\n\n";
  writeFileSync(
    join(root, "docs/design/new-subject.md"),
    header + "x".repeat(15001 - Buffer.byteLength(header)),
  );
  assert.ok(
    verifyDocumentation(root).errors.some((error) =>
      error.includes("new-subject.md: 15001B exceeds 15000B"),
    ),
  );
});

test("moving oversized design text into a new nested topic cannot escape its budget", () => {
  const root = fixture();
  mkdirSync(join(root, "docs/design/new-subject"), { recursive: true });
  writeFileSync(
    join(root, "docs/design/new-subject/detail.md"),
    "# Detail\n\n" + "x".repeat(15000),
  );
  assert.ok(
    verifyDocumentation(root).errors.some(
      (error) => error.includes("new-subject/detail.md:") && error.includes("exceeds 15000B"),
    ),
  );
});

test("design budgets count UTF-8 bytes rather than Chinese characters", () => {
  const root = fixture();
  const text = "# 设计\n\n" + "汉".repeat(5000);
  assert.ok(text.length < 15000);
  writeFileSync(join(root, "docs/design/chinese.md"), text);
  assert.ok(
    verifyDocumentation(root).errors.some(
      (error) => error.includes("chinese.md:") && error.includes("exceeds 15000B"),
    ),
  );
});

test("new Skill entries inherit the existing budget without a standing-file whitelist", () => {
  const root = fixture();
  mkdirSync(join(root, "skills/new-subject"), { recursive: true });
  writeFileSync(
    join(root, "skills/new-subject/SKILL.md"),
    "---\nname: new-subject\ndescription: A workflow.\n---\n# Subject\n\n" + "x".repeat(15000),
  );
  assert.ok(
    verifyDocumentation(root).errors.some(
      (error) => error.includes("skills/new-subject/SKILL.md:") && error.includes("exceeds 15000B"),
    ),
  );
});

test("historical designs and experiment source evidence do not acquire the active-design budget", () => {
  const root = fixture();
  mkdirSync(join(root, "docs/design/archived"), { recursive: true });
  mkdirSync(join(root, "docs/experiments"), { recursive: true });
  writeFileSync(join(root, "docs/design/current.md"), "# Current\n\nContract.\n");
  writeFileSync(
    join(root, "docs/design/archived/old.md"),
    "# Old\n\n**Status:** superseded\n**Superseded by:** [Current](../current.md)\n\n" +
      "x".repeat(15001),
  );
  writeFileSync(
    join(root, "docs/experiments/source-2026-10-14.md"),
    "# Source evidence\n\n" + "x".repeat(15001),
  );
  assert.deepEqual(verifyDocumentation(root).errors, []);
});

test("the parts shelf fails when it names a part src/rcp no longer exports", () => {
  const root = fixture();
  mkdirSync(join(root, "src", "rcp"), { recursive: true });
  mkdirSync(join(root, "docs", "guides"), { recursive: true });
  writeFileSync(join(root, "src", "rcp", "index.ts"), "export function reconcileOnce(): void {}\n");
  writeFileSync(
    join(root, "docs", "guides", "parts.md"),
    "# Shelf\n\n### `reconcileOnce(request)`\n\n### `removedPart()`\n",
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("'removedPart' is not exported")));
  assert.ok(!report.errors.some((error) => error.includes("'reconcileOnce' is not exported")));
});

function counterexampleFixture(entry: string[]): string {
  const root = fixture();
  mkdirSync(join(root, ".rcp"), { recursive: true });
  writeFileSync(
    join(root, ".rcp", "counterexamples.yaml"),
    ["counterexamples:", ...entry, ""].join("\n"),
  );
  return root;
}

test("a counterexample ledger enforces a reproducer per status", () => {
  assert.deepEqual(
    verifyDocumentation(
      counterexampleFixture([
        "  - id: ce-1",
        "    claim: some-claim",
        "    status: resolved",
        "    reproducer: npm run rtm:check",
        "    resolution: fixed the resolver",
      ]),
    ).errors,
    [],
  );

  const open = verifyDocumentation(
    counterexampleFixture(["  - id: ce-1", "    claim: some-claim", "    status: open"]),
  );
  assert.ok(open.errors.some((error) => error.includes("a open entry needs a reproducer")));

  const unsubstantiated = verifyDocumentation(
    counterexampleFixture([
      "  - id: ce-1",
      "    claim: some-claim",
      "    status: unsubstantiated",
      "    reproducer: npm run rtm:check",
    ]),
  );
  assert.ok(
    unsubstantiated.errors.some((error) =>
      error.includes("an unsubstantiated entry must not carry a reproducer"),
    ),
  );

  const unresolved = verifyDocumentation(
    counterexampleFixture([
      "  - id: ce-1",
      "    claim: some-claim",
      "    status: resolved",
      "    reproducer: npm run rtm:check",
    ]),
  );
  assert.ok(
    unresolved.errors.some((error) => error.includes("a resolved entry needs a resolution")),
  );

  const unnamed = verifyDocumentation(
    counterexampleFixture(["  - id: ce-1", "    status: unsubstantiated"]),
  );
  assert.ok(unnamed.errors.some((error) => error.includes(".claim is required")));
});

test("valid bilingual documentation surface passes", () => {
  const report = verifyDocumentation(fixture());
  assert.deepEqual(report.errors, []);
});

test("internal notes with broken links or no H1 warn without blocking", () => {
  const root = fixture();
  writeFileSync(join(root, "docs", "broken.md"), "[missing](absent.md)\n");
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
  assert.ok(report.warnings.some((warning) => warning.includes("missing H1")));
  assert.ok(report.warnings.some((warning) => warning.includes("broken local link")));
});

test("canonical entry documents fail on a broken local link", () => {
  const root = fixture();
  writeFileSync(join(root, "docs", "README.md"), "# Docs\n\n[missing](absent.md)\n");
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("broken local link")));
});

test("implemented decisions require status and sections", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "2026-08-24-incomplete.md"),
    "# Incomplete\n\n**Status:** proposed\n",
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("Status must match")));
  assert.ok(report.errors.some((error) => error.includes("missing section")));
});

test("a missing decision translation warns but does not fail", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "2026-08-24-choice.md"),
    "# Choice\n\n**Status:** implemented  \n**Approved:** explicit\n\n## Problem\nP\n\n## Decision\nD\n\n" +
      "## Alternatives considered\nA\n\n## Consequences\nC\n",
  );
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
  assert.ok(report.warnings.some((warning) => warning.includes("counterpart")));
});

test("implemented decisions must record how they were approved", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  const body =
    "\n## Problem\nP\n\n## Decision\nD\n\n## Alternatives considered\nA\n\n## Consequences\nC\n";
  writeFileSync(
    join(directory, "2026-08-24-missing.md"),
    `# Missing\n\n**Status:** implemented\n${body}`,
  );
  writeFileSync(
    join(directory, "2026-08-24-bad.md"),
    `# Bad\n\n**Status:** implemented  \n**Approved:** maybe\n${body}`,
  );
  writeFileSync(
    join(directory, "2026-08-24-ok.md"),
    `# Ok\n\n**Status:** implemented  \n**Approved:** explicit\n${body}`,
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("'**Approved:**' is required")));
  assert.ok(report.errors.some((error) => error.includes("'**Approved:**' must be one of")));
  assert.ok(!report.errors.some((error) => error.includes("2026-08-24-ok")));
});

test("decision filenames and lifecycle locations are unique", () => {
  const root = fixture();
  const content =
    "# Choice\n\n**Status:** implemented  \n**Approved:** explicit\n\n## Problem\nP\n\n## Decision\nD\n\n" +
    "## Alternatives considered\nA\n\n## Consequences\nC\n";
  for (const lifecycle of ["implemented", "archived"]) {
    const directory = join(root, "docs", "decisions", lifecycle);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "bad name.md"), content);
    writeFileSync(join(directory, "2026-08-24-choice.md"), content);
  }
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("YYYY-MM-DD-kebab-case")));
  assert.ok(report.errors.some((error) => error.includes("multiple lifecycle directories")));
});

test("decision status is exact and required sections are non-empty", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "2026-08-24-choice.md"),
    "# Choice\n\n**Status:** implemented-but-unverified\n\n## Problem\n\n## Decision\nD\n\n" +
      "## Alternatives considered\nA\n\n## Consequences\nC\n",
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("Status must match")));
  assert.ok(report.errors.some((error) => error.includes("empty section 'Problem")));
});

test("Skill frontmatter name and description are contractual", () => {
  const root = fixture();
  const directory = join(root, "skills", "memory-tool");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "SKILL.md"),
    "---\nname: wrong-name\ndescription:\n---\n\n# Memory tool\n",
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("Skill name must match directory")));
  assert.ok(report.errors.some((error) => error.includes("Skill description must be non-empty")));
});

test("bilingual decisions warn when they do not link to each other", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  const body =
    "**Status:** implemented  \n**Approved:** explicit\n\n## Problem\nP\n\n## Decision\nD\n\n" +
    "## Alternatives considered\nA\n\n## Consequences\nC\n";
  writeFileSync(join(directory, "2026-08-24-choice.md"), `# Choice\n\n${body}`);
  writeFileSync(join(directory, "2026-08-24-choice.zh-CN.md"), `# 选择\n\n${body}`);
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
  assert.ok(report.warnings.some((warning) => warning.includes("must link to each other")));
});

test("translated subtree instructions are not uncategorized content", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "docs/AGENTS.md"), "# Instructions\n\nLocal rules.\n");
  writeFileSync(join(root, "docs/AGENTS.zh-CN.md"), "# 指令\n\n本地规则。\n");
  assert.ok(
    !verifyDocumentation(root).warnings.some((warning) =>
      warning.includes("AGENTS.zh-CN.md: documentation content must live"),
    ),
  );
  writeFileSync(join(root, "docs/unplaced.md"), "# Unplaced\n\nContent.\n");
  assert.ok(
    verifyDocumentation(root).warnings.some((warning) =>
      warning.includes("unplaced.md: documentation content must live"),
    ),
  );
});

test("decision relationships parse every reciprocal link and still reject a missing one", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "docs/decisions/implemented");
  mkdirSync(directory, { recursive: true });
  const body =
    "## Problem\nP\n\n## Decision\nD\n\n## Alternatives considered\nA\n\n## Consequences\nC\n";
  const writeDecision = (name: string, relation: string): void => {
    writeFileSync(
      join(directory, name),
      `# Decision\n\n**Status:** implemented\n**Approved:** explicit\n${relation}\n\n${body}`,
    );
  };
  const first = "2026-10-18-first.md";
  const second = "2026-10-18-second.md";
  const third = "2026-10-18-third.md";
  writeDecision(first, `**Superseded by:** [second](${second}), [third](${third})`);
  writeDecision(second, `**Supersedes:** [first](${first})`);
  writeDecision(third, `**Supersedes:** [first](${first})`);
  const relationships = (): string[] =>
    verifyDocumentation(root).warnings.filter((warning) => warning.includes("not reciprocated"));
  assert.deepEqual(relationships(), []);
  writeDecision(third, "");
  assert.ok(relationships().some((warning) => warning.includes(third)));
  writeDecision(third, `**Supersedes:** [first](${first}), [second](${second})`);
  assert.ok(relationships().some((warning) => warning.includes(`by ${second}`)));
});

test("relationship examples below the header are not decision metadata", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "docs/decisions/implemented");
  mkdirSync(directory, { recursive: true });
  const body =
    "# Decision\n\n**Status:** implemented\n**Approved:** explicit\n\n" +
    "## Problem\nP\n\n## Decision\nD\n\n## Alternatives considered\nA\n\n## Consequences\nC\n";
  writeFileSync(join(directory, "2026-10-18-target.md"), body);
  writeFileSync(
    join(directory, "2026-10-18-example.md"),
    body + "\n```markdown\n**Supersedes:** [example](2026-10-18-target.md)\n```\n",
  );
  assert.ok(
    !verifyDocumentation(root).warnings.some((warning) => warning.includes("not reciprocated")),
  );
});

test("undated experiment filenames are advisory", () => {
  const root = fixture();
  const directory = join(root, "docs", "experiments");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "evaluation.md"), "# Evaluation\n");
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
  assert.ok(report.warnings.some((warning) => warning.includes("should end in -YYYY-MM-DD")));
});

for (const name of [
  "trial-2026-10-15.md",
  "trial-2026-10-15.zh-CN.md",
  "trial-results.md",
  "trial-results.zh-CN.md",
  "trial-notes.md",
  "trial-notes.zh-CN.md",
]) {
  test(`dated and rolling experiment names accept the language suffix: ${name}`, (t) => {
    const root = fixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, "docs", "experiments");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, name), "# Evidence\n\nMeasured result.\n");
    const report = verifyDocumentation(root);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.warnings, []);
  });
}

test("the Chinese suffix does not exempt an undated experiment from advisory naming", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "docs", "experiments");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "evaluation.zh-CN.md"), "# Evidence\n\nMeasured result.\n");
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
  assert.ok(report.warnings.some((warning) => warning.includes("should end in -YYYY-MM-DD")));
});

test("a missing public bilingual index fails", () => {
  const root = fixture();
  rmSync(join(root, "docs", "README.zh-CN.md"));
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("missing public bilingual document")));
});

test("uncategorized documentation content at docs root warns", () => {
  const root = fixture();
  writeFileSync(join(root, "docs", "orphan.md"), "# Orphan\n");
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
  assert.ok(report.warnings.some((warning) => warning.includes("must live in design/")));
});

test("decision header fields are a closed, unique set", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  const body =
    "## Problem\nP\n\n## Decision\nD\n\n## Alternatives considered\nA\n\n## Consequences\nC\n";
  writeFileSync(
    join(directory, "2026-08-24-unknown.md"),
    `# Unknown\n\n**Status:** implemented  \n**Approved:** explicit\n**Branch:** x\n\n${body}`,
  );
  writeFileSync(
    join(directory, "2026-08-24-duplicate.md"),
    `# Duplicate\n\n**Status:** implemented  \n**Approved:** explicit\n**Status:** rejected\n\n${body}`,
  );
  writeFileSync(
    join(directory, "2026-08-24-allowed.md"),
    `# Allowed\n\n**Status:** implemented  \n**Approved:** explicit\n**Relates to:** [x](../../README.md)\n\n${body}`,
  );
  writeFileSync(
    join(directory, "2026-08-24-archived.md"),
    `# Archived\n\n**Status:** implemented  \n**Approved:** explicit\n**Archived:** 2026-08-24\n\n${body}`,
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("unknown header field '**Branch:**'")));
  assert.ok(report.errors.some((error) => error.includes("appears 2 times")));
  assert.ok(report.errors.some((error) => error.includes("only valid in archived/")));
  assert.ok(!report.errors.some((error) => error.includes("2026-08-24-allowed.md")));
});

test("a header field below the first section is not a header field", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "2026-08-24-late.md"),
    "# Late\n\n## Problem\nP\n\n**Status:** implemented  \n**Approved:** explicit\n\n## Decision\nD\n\n" +
      "## Alternatives considered\nA\n\n## Consequences\nC\n",
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("missing required header field")));
});

test("implemented decisions reject every proposal-era heading", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  const headings = ["Proposal", "Plan", "Acceptance criteria"];
  headings.forEach((heading, index) => {
    writeFileSync(
      join(directory, `2026-08-2${index}-banned.md`),
      `# Banned\n\n**Status:** implemented  \n**Approved:** explicit\n\n## Problem\nP\n\n## Decision\nD\n\n` +
        `## Alternatives considered\nA\n\n## ${heading}\nB\n\n## Consequences\nC\n`,
    );
  });
  const report = verifyDocumentation(root);
  for (const heading of headings) {
    assert.ok(
      report.errors.some((error) => error.includes(`proposal-era heading '${heading}'`)),
      `expected a failure for '${heading}'`,
    );
  }
});

test("the decision summary counts non-empty Deferred sections", () => {
  const root = fixture();
  const directory = join(root, "docs", "decisions", "implemented");
  mkdirSync(directory, { recursive: true });
  const body =
    "**Status:** implemented  \n**Approved:** explicit\n\n## Problem\nP\n\n## Decision\nD\n\n" +
    "## Alternatives considered\nA\n\n";
  writeFileSync(
    join(directory, "2026-08-24-open.md"),
    `# Open\n\n${body}## Deferred\n- remaining work\n\n## Consequences\nC\n`,
  );
  writeFileSync(
    join(directory, "2026-08-24-done.md"),
    `# Done\n\n${body}## Deferred\n\nNone.\n\n## Consequences\nC\n`,
  );
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.decisions, { implemented: 2, open: 1 });
});

test("design documents accept only the closed header field set and the status enum", () => {
  const root = fixture();
  const directory = join(root, "docs", "design");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "bad-design.md"),
    "# Bad\n\n**Status:** implemented across core protocol\n**Owner:** someone\n\n## Body\n",
  );
  const report = verifyDocumentation(root);
  assert.ok(
    report.errors.some((error) => error.includes("is not one of draft, current, superseded")),
  );
  assert.ok(report.errors.some((error) => error.includes("unknown header field '**Owner:**'")));
});

test("a superseded design must live in archived/ and name its successor", () => {
  const root = fixture();
  const directory = join(root, "docs", "design");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "dead-design.md"), "# Dead\n\n**Status:** superseded\n\n## Body\n");
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("belongs in docs/design/archived/")));
  assert.ok(report.errors.some((error) => error.includes("needs a '**Superseded by:**' link")));
});

test("documents in design/archived/ must be superseded", () => {
  const root = fixture();
  const directory = join(root, "docs", "design", "archived");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "live-design.md"), "# Live\n\n**Status:** current\n\n## Body\n");
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("must be superseded")));
});

test("a current design and an archived superseded design pass", () => {
  const root = fixture();
  mkdirSync(join(root, "docs", "design", "archived"), { recursive: true });
  writeFileSync(
    join(root, "docs", "design", "live-design.md"),
    "# Live\n\n**Status:** current — calibrated later\n**Related:** [Old](archived/old-design.md)\n\n## Body\n\nCurrent behavior.\n",
  );
  writeFileSync(
    join(root, "docs", "design", "archived", "old-design.md"),
    "# Old\n\n**Status:** superseded\n**Superseded by:** [Live](../live-design.md)\n\n## Body\n",
  );
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
});

// A post-mortem's sections are the questions the record must answer, and its
// number is how the incident is referred to. Both are checked; the failure class
// in the index is what makes the corpus searchable.
const postmortemBody =
  "\n## Executive summary\nOne paragraph.\n\n## Summary\nWhat happened.\n\n## Impact\nWho was affected.\n\n" +
  "## Timeline\n- The order that produced it.\n\n## Root cause\nThe mechanism.\n\n" +
  "## Guardrails added\n- [the check](../../README.md)\n\n## Lessons\nWhat transfers.\n";

const postmortemBodyChinese =
  "\n## 执行摘要\n一段话。\n\n## 事件经过\n发生了什么。\n\n## 影响\n谁受影响。\n\n" +
  "## 时间线\n- 导致结果的那个顺序。\n\n## 根本原因\n机制。\n\n" +
  "## 新增防护\n- [检查](../../README.md)\n\n## 经验教训\n可迁移的部分。\n";

function postmortemRecord(status: string): string {
  return `# Post-mortem 0001: silent restore\n\n**Status:** ${status}\n${postmortemBody}`;
}

function postmortemIndex(rows: string[]): string {
  return (
    "# Post-mortems\n\n[中文](README.zh-CN.md)\n\n## Index\n\n" +
    "| # | Record | Failure class |\n| --- | --- | --- |\n" +
    rows.map((row) => `${row}\n`).join("")
  );
}

test("post-mortem records enforce a numbered name, an exact status, and sections", () => {
  const root = fixture();
  const directory = join(root, "docs", "postmortem");
  writeFileSync(join(directory, "silent-restore.md"), postmortemRecord("resolved"));
  writeFileSync(join(directory, "0001-bad-status.md"), postmortemRecord("fixed"));
  writeFileSync(
    join(directory, "0002-empty-section.md"),
    `# Post-mortem 0002: empty\n\n**Status:** resolved\n${postmortemBody.replace(
      "## Guardrails added\n- [the check](../../README.md)\n",
      "## Guardrails added\n",
    )}`,
  );
  writeFileSync(
    join(directory, "0003-no-status.md"),
    `# Post-mortem 0003: no status\n\n**Owner:** someone\n${postmortemBody}`,
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("is named NNNN-kebab-case.md")));
  assert.ok(report.errors.some((error) => error.includes("'**Status:**' must be one of")));
  assert.ok(report.errors.some((error) => error.includes("empty section 'Guardrails added'")));
  assert.ok(report.errors.some((error) => error.includes("unknown header field '**Owner:**'")));
  assert.ok(
    report.errors.some((error) => error.includes("missing required header field '**Status:**'")),
    "a record without a status line fails",
  );
});

test("post-mortem numbering is contiguous from 0001 and unique", () => {
  const gap = fixture();
  writeFileSync(join(gap, "docs", "postmortem", "0001-first.md"), postmortemRecord("resolved"));
  writeFileSync(join(gap, "docs", "postmortem", "0003-third.md"), postmortemRecord("open"));
  const gapReport = verifyDocumentation(gap);
  assert.ok(gapReport.errors.some((error) => error.includes("0002 is missing")));

  const duplicate = fixture();
  writeFileSync(
    join(duplicate, "docs", "postmortem", "0001-first.md"),
    postmortemRecord("resolved"),
  );
  writeFileSync(
    join(duplicate, "docs", "postmortem", "0001-second.md"),
    postmortemRecord("resolved"),
  );
  const duplicateReport = verifyDocumentation(duplicate);
  assert.ok(duplicateReport.errors.some((error) => error.includes("number 0001 is used by")));
});

test("a record and its translation are one record, not two names and not a naming error", () => {
  // The naming rule asks for `NNNN-slug.md`; the bilingual contract asks for a
  // `NNNN-slug.zh-CN.md` beside it. The first version of the rule rejected the second —
  // the one file the policy tells an author to write failed as misnamed, so no record in
  // this tier could carry the translation the tier's own README asks for. Numbering and
  // the index still count the English name, so a pair is one record and one row.
  const root = fixture();
  const directory = join(root, "docs", "postmortem");
  writeFileSync(
    join(directory, "0001-silent-restore.md"),
    `# Post-mortem 0001: silent restore\n\n**Status:** resolved\n\n[中文](0001-silent-restore.zh-CN.md)\n${postmortemBody}`,
  );
  writeFileSync(
    join(directory, "0001-silent-restore.zh-CN.md"),
    `# 事故复盘 0001：静默恢复\n\n**Status:** resolved\n\n[English](0001-silent-restore.md)\n${postmortemBodyChinese}`,
  );
  writeFileSync(
    join(directory, "README.md"),
    postmortemIndex(["| [0001](0001-silent-restore.md) | silent restore | silent degradation |"]),
  );
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
});

test("a translation still has to carry the record's header and sections", () => {
  // Exempting the translation from the naming rule must not exempt it from the record
  // contract it mirrors, or `docs/postmortem/` would accumulate Chinese files whose
  // English originals are complete and whose translations are not.
  const root = fixture();
  const directory = join(root, "docs", "postmortem");
  writeFileSync(
    join(directory, "0001-silent-restore.zh-CN.md"),
    `# 事故复盘 0001：静默恢复\n\n[English](0001-silent-restore.md)\n${postmortemBodyChinese.replace(
      "## 新增防护\n- [检查](../../README.md)\n",
      "## 新增防护\n",
    )}`,
  );
  const report = verifyDocumentation(root);
  assert.ok(
    report.errors.some((error) =>
      error.includes("0001-silent-restore.zh-CN.md: missing required header field '**Status:**'"),
    ),
  );
  assert.ok(
    report.errors.some((error) =>
      error.includes("0001-silent-restore.zh-CN.md: empty section 'Guardrails added'"),
    ),
  );
});

test("a translated header field is reported as the unknown field it is", () => {
  // `**状态：**` on a full-width colon slipped past the field scan entirely, so the author
  // was told the English field was missing: true, but it hides the actual mistake, and the
  // mistake is the one a translator is most likely to make.
  const root = fixture();
  const directory = join(root, "docs", "postmortem");
  writeFileSync(
    join(directory, "0001-silent-restore.zh-CN.md"),
    `# 事故复盘 0001：静默恢复\n\n**状态：** open\n\n[English](0001-silent-restore.md)\n${postmortemBodyChinese}`,
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("unknown header field '**状态:**'")));
  assert.ok(
    report.errors.some((error) =>
      error.includes("the field name and its colon stay English in a translation"),
    ),
  );
});

test("the post-mortem index lists every record exactly once", () => {
  const root = fixture();
  const directory = join(root, "docs", "postmortem");
  writeFileSync(join(directory, "0001-silent-restore.md"), postmortemRecord("resolved"));

  writeFileSync(join(directory, "README.md"), postmortemIndex([]));
  const missing = verifyDocumentation(root);
  assert.ok(missing.errors.some((error) => error.includes("is not listed in the index")));

  const row = "| [0001](0001-silent-restore.md) | silent restore | silent degradation |";
  writeFileSync(join(directory, "README.md"), postmortemIndex([row, row]));
  const duplicated = verifyDocumentation(root);
  assert.ok(duplicated.errors.some((error) => error.includes("is listed 2 times")));

  writeFileSync(join(directory, "README.md"), postmortemIndex([row]));
  const report = verifyDocumentation(root);
  assert.deepEqual(report.errors, []);
});

test("docs check rejects both original and newly discovered active-design defects", () => {
  const root = fixture();
  const defect = "# Topic\n## Repeated\nOne\n## Repeated\nTwo\n";
  writeFileSync(join(root, "docs/design/documentation-governance.md"), defect);
  writeFileSync(join(root, "docs/design/unregistered.md"), defect);
  const report = verifyDocumentation(root);
  assert.ok(
    report.errors.some((error) => error.includes("documentation-governance.md: duplicate sibling")),
  );
  assert.ok(report.errors.some((error) => error.includes("unregistered.md: duplicate sibling")));
});

test("removing a registered hygiene document cannot turn its check into a silent skip", () => {
  const root = fixture();
  rmSync(join(root, "docs/design/documentation-governance.md"));
  assert.ok(
    verifyDocumentation(root).errors.some((error) =>
      error.includes("documentation-governance.md: missing hygiene pilot document"),
    ),
  );
});

test("skills fail on unknown npm scripts and warn on missing repo source paths", () => {
  const root = fixture();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { check: "tsc --noEmit" } }));
  const skillDir = join(root, "skills", "sample");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: sample\ndescription: sample skill\n---\n\n# Sample\n\n## Details\n\nRun `npm run check` or `npm run missing:script`, and inspect `src/missing/file.ts`.\n",
  );
  const report = verifyDocumentation(root);
  assert.ok(report.errors.some((error) => error.includes("npm run missing:script")));
  assert.ok(!report.errors.some((error) => error.includes("npm run check")));
  assert.ok(report.warnings.some((warning) => warning.includes("src/missing/file.ts")));
});

test("source comments fail when referencing a missing docs or skills markdown file", () => {
  const root = fixture();
  mkdirSync(join(root, "src", "sample"), { recursive: true });
  mkdirSync(join(root, "docs", "design"), { recursive: true });
  writeFileSync(join(root, "docs", "design", "current.md"), "# Current\n\n## Scope\n\nValid.\n");
  writeFileSync(
    join(root, "src", "sample", "index.ts"),
    "// See docs/design/current.md and docs/design/missing.md\nexport const ok = true;\n",
  );
  const report = verifyDocumentation(root);
  assert.ok(
    report.errors.some((error) =>
      error.includes("broken documentation reference 'docs/design/missing.md'"),
    ),
  );
  assert.ok(!report.errors.some((error) => error.includes("docs/design/current.md")));
});
