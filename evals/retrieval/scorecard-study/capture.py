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
    (source / "replay.mts").write_bytes(script.read_bytes())
    command = ["node", "replay.mts", "--root", str(args.root.resolve(strict=True)), "--out",
               str(args.out.resolve()), "--revision", REVISION]
    if args.sample is not None:
        command += ["--sample", str(args.sample)]
    subprocess.run(command, cwd=source, env=env, check=True)
