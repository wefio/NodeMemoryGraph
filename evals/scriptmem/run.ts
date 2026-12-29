/** Thin end-to-end MCQ runner for ScriptMem against an NMG HTTP server. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { loadScriptMem } from "../benchmarks/loaders.ts";
import type { BenchmarkCase } from "../benchmarks/types.ts";
import {
  goldLetters,
  predictedLetters,
  scoreScriptMemItem,
  summarizeScriptMemResults,
} from "./score.ts";

const INGEST_CHUNK_SIZE = 128;
const MAX_CTX_CHARS = 300_000;

const ANSWER_SYSTEM = [
  "You are answering a multiple-choice question based on the retrieved narrative/dialogue memories below.",
  "Use ONLY the provided memories and careful reasoning.",
  "Output ONLY the final answer in the exact required format with NO explanation:",
  "- For single_choice: (B)",
  "- For multi_select: (A, C, D)  [all and only correct options, sorted]",
  "- For ordering: (D, A, C, B)  [exact chronological/logical order]",
].join("\n");

interface ScriptMemContextRecord {
  id: string;
  work: string;
  qaType: string;
  question: string;
  answer: unknown;
  context: string;
  ctxChars: number;
}

interface ScriptMemQaRecord extends ScriptMemContextRecord {
  prediction: string;
  gold: string[];
  predicted: string[];
  malformed: boolean;
  score: number;
}

interface RunnerOptions {
  dataDir: string;
  works: Set<string> | null;
  nmgUrl: string;
  topK: number;
  limit: number | undefined;
  skipIngest: boolean;
  llmBaseUrl: string;
  llmApiKey: string;
  model: string;
  concurrency: number;
  outDir: string;
  exportOnly: boolean;
}

function parsePositiveInt(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${flag}: expected positive integer, got ${raw}`);
  }
  return value;
}

function parseRunnerOptions(argv: string[]): RunnerOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      "data-dir": { type: "string", default: ".benchmarks/official/ScriptMem_sources/built" },
      works: { type: "string" },
      "nmg-url": { type: "string", default: "http://127.0.0.1:18797" },
      "top-k": { type: "string", default: "20" },
      limit: { type: "string" },
      "skip-ingest": { type: "boolean", default: false },
      "llm-base-url": { type: "string", default: "http://127.0.0.1:3425/v1" },
      "llm-api-key": { type: "string" },
      model: { type: "string", default: "auto/deepseek-v4-flash" },
      concurrency: { type: "string", default: "4" },
      out: { type: "string" },
      "export-only": { type: "boolean", default: false },
    },
    strict: true,
  });
  if (!values.out) throw new Error("Missing required --out <directory>");
  const worksRaw = values.works?.trim();
  const works = worksRaw
    ? new Set(
        worksRaw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      )
    : null;
  return {
    dataDir: resolve(values["data-dir"]),
    works,
    nmgUrl: values["nmg-url"].replace(/\/+$/u, ""),
    topK: parsePositiveInt(values["top-k"], 20, "--top-k"),
    limit: values.limit === undefined ? undefined : parsePositiveInt(values.limit, 1, "--limit"),
    skipIngest: values["skip-ingest"],
    llmBaseUrl: values["llm-base-url"].replace(/\/+$/u, ""),
    llmApiKey: values["llm-api-key"] ?? process.env.OPENAI_API_KEY ?? "magpie",
    model: values.model,
    concurrency: parsePositiveInt(values.concurrency, 4, "--concurrency"),
    outDir: resolve(values.out),
    exportOnly: values["export-only"],
  };
}

async function postJson<T>(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`POST ${url} failed (${response.status}): ${text.slice(0, 300)}`);
  }
  return (await response.json()) as T;
}

function workOf(item: BenchmarkCase): string {
  const work = item.officialMetadata.work;
  return typeof work === "string" && work ? work : item.id.split(":")[0]!;
}

async function ingestWork(nmgUrl: string, work: string, sample: BenchmarkCase): Promise<number> {
  const userId = `scriptmem:${work}`;
  let ingested = 0;
  for (const session of sample.sessions) {
    const sessionId = `${work}:${session.id}`;
    for (let offset = 0; offset < session.turns.length; offset += INGEST_CHUNK_SIZE) {
      const chunk = session.turns.slice(offset, offset + INGEST_CHUNK_SIZE).map((turn) => ({
        role: turn.role,
        content: turn.content,
      }));
      await postJson(`${nmgUrl}/add`, {
        user_id: userId,
        session_id: sessionId,
        request_id: `${sessionId}:${offset}`,
        messages: chunk,
      });
      ingested += chunk.length;
    }
  }
  return ingested;
}

async function collectContexts(
  options: RunnerOptions,
  cases: readonly BenchmarkCase[],
): Promise<ScriptMemContextRecord[]> {
  const byWork = new Map<string, BenchmarkCase[]>();
  for (const item of cases) {
    const work = workOf(item);
    const list = byWork.get(work) ?? [];
    list.push(item);
    byWork.set(work, list);
  }
  const records: ScriptMemContextRecord[] = [];
  for (const [work, items] of byWork.entries()) {
    if (!options.skipIngest) {
      const count = await ingestWork(options.nmgUrl, work, items[0]!);
      console.log(`[scriptmem:ingest] ${work}: ${count} msgs`);
    }
    const userId = `scriptmem:${work}`;
    for (const item of items) {
      const body = await postJson<{ rendered?: string }>(`${options.nmgUrl}/search`, {
        user_id: userId,
        query: item.question,
        top_k: options.topK,
      });
      const context = body.rendered ?? "";
      records.push({
        id: item.id,
        work,
        qaType: item.category,
        question: item.question,
        answer: item.officialMetadata.answer,
        context,
        ctxChars: context.length,
      });
    }
    console.log(`[scriptmem:search] ${work} k=${options.topK}: ${items.length} questions`);
  }
  return records;
}

function buildUserPrompt(record: ScriptMemContextRecord): string {
  const context =
    record.context.length > MAX_CTX_CHARS
      ? `${record.context.slice(0, MAX_CTX_CHARS)}\n...[truncated]...`
      : record.context;
  return [
    `Question Type: ${record.qaType}`,
    `Retrieved Memories:\n${context}`,
    "",
    `Question:\n${record.question}`,
    "",
    "Final Answer:",
  ].join("\n");
}

async function answerQuestion(
  options: RunnerOptions,
  record: ScriptMemContextRecord,
): Promise<ScriptMemQaRecord> {
  const payload = {
    model: options.model,
    temperature: 0,
    messages: [
      { role: "system", content: ANSWER_SYSTEM },
      { role: "user", content: buildUserPrompt(record) },
    ],
  };
  const body = await postJson<{ choices?: Array<{ message?: { content?: string } }> }>(
    `${options.llmBaseUrl}/chat/completions`,
    payload,
    { authorization: `Bearer ${options.llmApiKey}` },
  );
  const prediction = body.choices?.[0]?.message?.content ?? "";
  const gold = goldLetters(record.answer);
  const { letters, malformed } = predictedLetters(prediction, record.qaType);
  const score = scoreScriptMemItem(record.qaType, gold, letters, malformed);
  return { ...record, prediction, gold, predicted: letters, malformed, score };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]!, current);
    }
  };
  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

async function main(argv: string[]): Promise<void> {
  const options = parseRunnerOptions(argv);
  let cases = loadScriptMem(options.dataDir);
  if (options.works) {
    cases = cases.filter((item) => options.works!.has(workOf(item)));
  }
  if (options.limit !== undefined) {
    cases = cases.slice(0, options.limit);
  }
  mkdirSync(options.outDir, { recursive: true });
  const contexts = await collectContexts(options, cases);
  writeFileSync(join(options.outDir, "contexts.json"), JSON.stringify(contexts, null, 2), "utf8");
  if (options.exportOnly) {
    console.log(`[scriptmem] exported ${contexts.length} contexts to ${options.outDir}`);
    return;
  }
  const results = await mapWithConcurrency(contexts, options.concurrency, (record) =>
    answerQuestion(options, record),
  );
  const jsonl = `${results.map((item) => JSON.stringify(item)).join("\n")}\n`;
  writeFileSync(join(options.outDir, "qa_results.jsonl"), jsonl, "utf8");
  const summary = summarizeScriptMemResults(results);
  writeFileSync(join(options.outDir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify(summary, null, 2));
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  await main(process.argv.slice(2));
}
