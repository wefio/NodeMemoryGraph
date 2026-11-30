import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { MemoryBackend, MemoryVectorQuery } from "../../src/core/memory/backend.ts";
import { CachedOmniEmbeddingClient } from "../omnimemeval/embedding-cache.ts";

export const BGE_SMALL_INDEX_ID = "bge-small-en-v1.5@1e9807091681";
const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

const WORKER_SCRIPT = `
import json, os, sys
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
from sentence_transformers import SentenceTransformer
model = SentenceTransformer("BAAI/bge-small-en-v1.5")
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    texts = req.get("texts", [])
    vecs = model.encode(texts, batch_size=64, normalize_embeddings=True, show_progress_bar=False)
    sys.stdout.write(json.dumps(vecs.tolist()) + "\\n")
    sys.stdout.flush()
`.trim();

class PythonBgeWorker {
  readonly indexId = BGE_SMALL_INDEX_ID;
  readonly #pythonExe: string;
  #proc: ChildProcessWithoutNullStreams | undefined;
  #pendingResolve: ((vecs: number[][]) => void) | undefined;
  #pendingReject: ((err: Error) => void) | undefined;
  #queue: Promise<void> = Promise.resolve();

  constructor(pythonExe: string) {
    this.#pythonExe = pythonExe;
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.#proc) return this.#proc;
    const proc = spawn(this.#pythonExe, ["-X", "utf8", "-u", "-c", WORKER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      const resolve = this.#pendingResolve;
      this.#pendingResolve = undefined;
      this.#pendingReject = undefined;
      if (resolve) resolve(JSON.parse(line) as number[][]);
    });
    proc.on("exit", (code) => {
      this.#proc = undefined;
      if (this.#pendingReject) {
        const reject = this.#pendingReject;
        this.#pendingResolve = undefined;
        this.#pendingReject = undefined;
        reject(new Error(`bge python worker exited unexpectedly (${String(code)})`));
      }
    });
    this.#proc = proc;
    return proc;
  }

  private encodeRaw(texts: string[]): Promise<number[][]> {
    const run = async () => {
      if (texts.length === 0) return [];
      const proc = this.ensureStarted();
      return await new Promise<number[][]>((resolve, reject) => {
        this.#pendingResolve = resolve;
        this.#pendingReject = reject;
        proc.stdin.write(`${JSON.stringify({ texts })}\n`);
      });
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  embedQueries(inputs: string[]): Promise<number[][]> {
    return this.encodeRaw(inputs.map((text) => `${BGE_QUERY_PREFIX}${text}`));
  }

  embedDocuments(inputs: string[]): Promise<number[][]> {
    return this.encodeRaw(inputs);
  }

  close(): void {
    if (!this.#proc) return;
    this.#proc.kill();
    this.#proc = undefined;
  }
}

export interface LocalBgeHandle {
  readonly indexId: string;
  embedQueries(inputs: string[]): Promise<number[][]>;
  embedDocuments(inputs: string[]): Promise<number[][]>;
  close(): void;
}

export function resolveBgePythonPath(benchmarkRoot = ".benchmarks"): string | undefined {
  for (const candidate of [
    join(benchmarkRoot, "bge-venv/Scripts/python.exe"),
    join(benchmarkRoot, "bge-venv/bin/python"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function openLocalBgeEmbedder(
  cacheDbPath = ".benchmarks/shared-embedding-cache.sqlite",
  benchmarkRoot?: string,
): LocalBgeHandle | undefined {
  const pyPath = resolveBgePythonPath(benchmarkRoot);
  if (!pyPath && !existsSync(cacheDbPath)) return undefined;
  const worker = new PythonBgeWorker(pyPath ?? "python");
  const cached = new CachedOmniEmbeddingClient(cacheDbPath, worker, { cacheOnly: !pyPath });
  return {
    indexId: BGE_SMALL_INDEX_ID,
    embedQueries: (inputs) => cached.embedQueries(inputs),
    embedDocuments: (inputs) => cached.embedDocuments(inputs),
    close: () => {
      cached.close();
      worker.close();
    },
  };
}

export async function indexBackendWithBge(
  backend: MemoryBackend,
  embedder: LocalBgeHandle,
): Promise<number> {
  if (!backend.vectorIndex) return 0;
  let total = 0;
  while (true) {
    const docs = backend.vectorIndex.pending(embedder.indexId, 200);
    if (docs.length === 0) break;
    const vectors = await embedder.embedDocuments(docs.map((doc) => doc.text));
    backend.vectorIndex.save(embedder.indexId, docs, vectors);
    total += docs.length;
  }
  return total;
}

export async function buildBgeQueryVector(
  embedder: LocalBgeHandle,
  queryText: string,
): Promise<MemoryVectorQuery> {
  const [vector] = await embedder.embedQueries([queryText]);
  return {
    indexId: embedder.indexId,
    vector: vector ?? [],
    mode: "hybrid",
  };
}
