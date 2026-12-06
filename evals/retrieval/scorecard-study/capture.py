"""Capture frozen PR #220 scorecards using a disposable source snapshot."""
import argparse
import io
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile

REVISION = "6dcb065c1febe6bf5caab346a25874457da8808f"

def patch(source, before, after):
    text = source.read_text(encoding="utf-8")
    if text.count(before) != 1:
        raise ValueError(f"Expected one trace anchor in {source.name}: {before}")
    source.write_text(text.replace(before, after, 1), encoding="utf-8")

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--repo", type=Path, required=True)
parser.add_argument("--root", type=Path, required=True)
parser.add_argument("--out", type=Path, required=True)
parser.add_argument("--sample", type=int)
parser.add_argument("--components", action="store_true", help="also observe the terms before grouping")
parser.add_argument("--temporal", action="store_true", help="capture query and candidate date intervals")
parser.add_argument("--neighborhood", action="store_true", help="capture matched neighborhood inputs")
parser.add_argument("--redundancy", action="store_true", help="capture graph and anonymous statement term sets")
parser.add_argument("--full-corpus", action="store_true", help="bypass coarse truncation and stream all 44 columns")
parser.add_argument("--tensor-content", action="store_true", help="emit sparse content once per exhaustive user store")
args = parser.parse_args()
repo = args.repo.resolve(strict=True)
script = Path(__file__).with_name("replay.mts")
with tempfile.TemporaryDirectory(prefix="nmg-scorecard-study-") as temporary:
    source = Path(temporary)
    archive = subprocess.check_output(
        ["git", "archive", REVISION, "src", "evals", "scripts/lib", "package.json"], cwd=repo
    )
    with tarfile.open(fileobj=io.BytesIO(archive)) as packed:
        packed.extractall(source, filter="data")
    env = {k: v for k, v in os.environ.items() if not k.startswith(("NMG_EMBED", "NMG_SUMMARY", "NMG_JUDGE"))}
    dependencies = (repo / "node_modules").resolve(strict=True)
    if os.name == "nt":
        env["NMG_REPLAY_DEPENDENCIES"] = str(dependencies)
        env["NMG_REPLAY_LINK"] = str(source / "node_modules")
        subprocess.run([
            "pwsh", "-NoProfile", "-Command",
            "New-Item -ItemType Junction -Path $env:NMG_REPLAY_LINK -Target $env:NMG_REPLAY_DEPENDENCIES | Out-Null",
        ], env=env, check=True)
    else:
        (source / "node_modules").symlink_to(dependencies, target_is_directory=True)

    # Install observers only in the archived source. Ranking and feature extraction keep their production code.
    smooth = source / "src/engine/operators/smooth-ksensitive-rerank.ts"
    patch(smooth, "interface GroupedFeatures {",
          "interface GroupedFeatures {\n  readonly components?: readonly number[][];")
    if args.components or args.full_corpus or args.tensor_content:
        patch(smooth, "  const precisionTarget = precision ?? fine;", """  const precisionTarget = precision ?? fine;
  const fields = fusedBm25(candidates, context.queryText, {
    bm25fWeight: Math.max(0, cfg.bm25fWeight), qtfWeight: 0, poolIndices,
  });
  const qtf = fusedBm25(candidates, context.queryText, {
    bm25fWeight: 0, qtfWeight, poolIndices,
  });
  const components = candidates.map((candidate, i) => [
    candidate.combinedScore,
    cfg.recencyStart * recency[i]!,
    fields[i]!, qtf[i]!, cfg.precStart * (cfg.intentRatio * intent[i]!),
    cfg.coverageWeight * (cov?.coverage[i] ?? 0), cfg.proximityWeight * (cov?.proximity[i] ?? 0),
    (cfg.recencyPeak - cfg.recencyStart) * recency[i]!,
    cfg.turnMax * turn[i]!, cfg.turnMax * 0.35 * chrono[i]!, cfg.conceptMax * concept[i]!,
    cfg.sessionMax * session[i]!, cfg.sessionMax * 0.5 * temporal[i]!, cfg.lineageMax * lineage[i]!,
  ]);""")
        patch(smooth, "return { base, fine, precision, recency, turn, session };",
              "return { base, fine, precision, recency, turn, session, components };")
    patch(smooth, 'function slotWeights(', """export let captureScorecards: undefined | ((features: GroupedFeatures, slots: SlotWeights[]) => void);
export function setScorecardObserver(observer: typeof captureScorecards): void {
  captureScorecards = observer;
}

function slotWeights(""")
    patch(smooth, '    const features = extractFeatures(candidates, context, cfg, deps);',
          """    const features = extractFeatures(candidates, context, cfg, deps);
    captureScorecards?.(features, [...Array.from({ length: 25 }, (_, i) => i + 1), 60]
      .map((slot) => slotWeights(slot, cfg)));""")
    ranking = source / "src/engine/operators/piecewise-rerank.ts"
    patch(ranking, "const RANK_IDS_OP =", """export let observeRerank: undefined | ((candidates: readonly RerankCandidate[], queryText: string) => void);
export function setRerankObserver(observer: typeof observeRerank): void {
  observeRerank = observer;
}
const RANK_IDS_OP =""")
    patch(ranking, "): Promise<RerankCandidate[]> {\n  if (",
          "): Promise<RerankCandidate[]> {\n  observeRerank?.(candidates, queryText);\n  if (")
    cache = source / "evals/omnimemeval/embedding-cache.ts"
    patch(cache, "    this.#db = new DatabaseSync(databasePath);",
          "    this.#db = new DatabaseSync(databasePath, { readOnly: this.#cacheOnly });\n    if (this.#cacheOnly) return;")
    fusion = source / "src/engine/operators/local-log-odds.ts"
    patch(fusion, "function calibrate(", "export function calibrate(")
    if args.full_corpus or args.tensor_content:
        sqlite = source / "src/backends/sqlite/sqlite-backend.ts"
        patch(sqlite, "const LOCAL_MEMORY_TABLE", """import { fullCorpusInput } from "../../../evals/retrieval/scorecard-study/full-corpus-input.mts";

const LOCAL_MEMORY_TABLE""")
        patch(sqlite, "    const vector = this.vectorIndex.candidates(view, query, semantic);", """    const db = this.reader(view);
    const candidates = fullCorpusInput(
      db, this.namespace, query, ftsExpression(query.text), surfaceTrigramExpression(query.text),
      SURFACE_TRIGRAM_WEIGHT, (ids) => this.vectorIndex.scoresFor(view, ids, semantic),
    );
    return { vectorIds: [], lexicalIds: [], candidates: withSourceTurnMetadata(db, this.namespace, candidates) };
  }

  boundedHybridCandidates(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic: MemoryVectorQuery,
  ): MemoryHybridPage {
    const vector = this.vectorIndex.candidates(view, query, semantic);""")
    (source / "replay.mts").write_bytes(script.read_bytes())
    input_dir = source / "evals/retrieval/scorecard-study"
    input_dir.mkdir(parents=True, exist_ok=True)
    for name in ("temporal-input.mts", "neighborhood-input.mts", "full-corpus-input.mts", "tensor-content.mts"):
        (input_dir / name).write_bytes(script.with_name(name).read_bytes())
    command = ["node", "replay.mts", "--root", str(args.root.resolve(strict=True)), "--out",
               str(args.out.resolve()), "--revision", REVISION]
    if args.sample is not None:
        command += ["--sample", str(args.sample)]
    if args.temporal:
        command += ["--temporal"]
    if args.neighborhood:
        command += ["--neighborhood"]
    if args.redundancy:
        command += ["--redundancy"]
    if args.tensor_content:
        command += ["--full-corpus", "--tensor-content"]
    elif args.full_corpus:
        command += ["--full-corpus", "--temporal", "--redundancy"]
    subprocess.run(command, cwd=source, env=env, check=True)
