"""Q/K contracts and coordinates of the certified global S20 basis."""
import argparse
import json
from pathlib import Path

from algebraic_basis import STATIC_CURVE_GROUP
from qkv_replay import NEW, REBUILT
from unified_tensor import NAMES

AXES = {
    "fields": ["candidate", "field", "matched term"],
    "positions": ["candidate", "token position", "matched term"],
    "attributes": ["candidate", "attribute"],
    "anchors": ["candidate", "query-selected anchor", "relation"],
    "intervals": ["candidate", "interval", "endpoint"],
    "neighbors": ["candidate", "neighbor", "term"],
    "response": ["candidate", "relation", "response channel"],
    "selected": ["candidate", "selected candidate"],
    "chunks": ["candidate", "chunk"],
    "fts": ["candidate", "index route", "MATCH expression"],
    "offsets": ["candidate", "signed offset", "response channel"],
}

CONTRACT = {
    "recencyIntercept": ("attributes", "recency", "clock and population; intercept curve"),
    "recencyAmplitude": ("attributes", "recency", "same factor; sigmoid slot curve"),
    "bm25f": ("fields", "saturate-reduce", "field length and weights; IDF; lane max"),
    "bm25Qtf": ("fields", "saturate-reduce", "statement lane, query term frequency; lane max"),
    "intent": ("attributes", "conditional", "query intent and candidate rules"),
    "coverage": ("positions", "presence", "distinct matched terms / distinct query terms"),
    "proximity": ("positions", "min-span", "minimum distinct-term gap"),
    "vector": ("chunks", "max-mean-calibrate", "cosine, 0.8 max + 0.2 mean; pool calibration"),
    "termFts": ("fts", "calibrate", "word MATCH and lexical mass share"),
    "trigramFts": ("fts", "calibrate", "trigram MATCH and 0.35 mass weight"),
    "dynamic.link": ("selected", "max", "physical adjacency over selected axis"),
    "dynamic.redundancy": ("selected", "max", "negative Jaccard max over selected axis"),
    "lexicalFeedbackDelta": ("fields", "feedback", "transpose projection, norm, beta=1/4; subtract direct"),
}
for name in ("turn", "chronology", "concept", "session", "temporal", "lineage"):
    CONTRACT[name] = ("anchors", "conditional", name + " pivot; query anchors and statistics")
for source in ("event", "mentions"):
    for name, op, param in (
        ("exactMatch", "presence", "raw interval key"), ("grainMatch", "presence", "grain interval key"),
        ("tbm25", "saturate-reduce", "raw key and interval TF/length/IDF"),
        ("tbm25Grain", "saturate-reduce", "grain key and interval TF/length/IDF"),
        ("endpoints", "interval-reduce", "endpoint distance, query width; max"),
        ("queryCoverage", "interval-reduce", "intersection / query width; max"),
        ("recordCoverage", "interval-reduce", "intersection / record width; max"),
        ("cutoff", "interval-reduce", "directional boundary and record width; max"),
    ):
        CONTRACT[f"{source}.{name}"] = ("intervals", op, source + "; " + param)
for name, q, op, param in (
    ("single", "fields", "saturate-reduce", "direct normalized counts"),
    ("independent", "neighbors", "compose", "direct plus saturation of neighbor mean bag"),
    ("joint", "neighbors", "saturate-reduce", "saturate center plus mean bag"),
    ("residual", "neighbors", "compose", "joint minus independent"),
    ("hop1", "response", "relation-mix", "P on lexical response"),
    ("hop2", "response", "relation-mix", "P squared on lexical response"),
    ("separateHop1", "response", "compose", "direct plus one step; zero neighbor term on isolates"),
    ("jointHop1", "response", "compose", "half joint plus half one step"),
    ("arnoldi1", "response", "orthogonalize", "first centered Krylov residual"),
    ("arnoldi2", "response", "orthogonalize", "second centered Krylov residual"),
):
    CONTRACT["neighbor." + name] = (q, op, param)
for name, param in (("pairMean1", "mean over neighbors"), ("termMax1", "max per term before projection"),
                    ("pairMax1", "max after projection")):
    CONTRACT[name] = ("neighbors", "compose", "saturation gain then " + param)
for name, param in (("ring4", "abs(delta)=4"), ("ring8", "abs(delta)=8"),
                    ("ring16", "abs(delta)=16"), ("ringBeyond16", "abs(delta)>16")):
    CONTRACT[name] = ("offsets", "offset-mix", param + "; masked lexical mean")
for name, param in (
    ("turnVector", "turn"), ("sessionVector", "session"), ("nodeVector", "node"), ("timeVector", "time"),
    ("turnAfterTime", "turn after time"), ("timeAfterTurn", "time after turn"),
    ("turnResolvent", "turn normalized Neumann alpha=1/2"), ("timeResolvent", "time normalized Neumann alpha=1/2"),
):
    CONTRACT[name] = ("response", "relation-mix", param + "; vector channel")

ALIASES = {"sessionVector": {"nodeVector": 1}, "lineage": {},
           "neighbor.independent": {"neighbor.joint": 1, "neighbor.residual": -1},
           "neighbor.jointHop1": {"neighbor.joint": 0.5, "neighbor.hop1": 0.5},
           "event.grainMatch": {"event.recordCoverage": 1}}


def catalogue(basis):
    assert set(CONTRACT) == set(NAMES)
    assert set(basis) | set(ALIASES) == set(NAMES) - {"dynamic.link", "dynamic.redundancy"}
    directions = {}
    slots = iter(map(int, STATIC_CURVE_GROUP))
    for name in NAMES:
        q, k, params = CONTRACT[name]
        dynamic = name.startswith("dynamic.")
        coords = None if dynamic else ({name: 1} if name in basis else ALIASES[name])
        directions[name] = {"Q": q, "K": k, "parameters": params, "V": ["candidate"],
                            "needsSelectedSet": dynamic, "slotCurve": None if dynamic else next(slots),
                            "S20BasisCoordinates": coords,
                            "replay": "reconstructed" if name in REBUILT else "legacy or capture"}
    return {"QAxes": AXES, "basis": basis, "directions": directions,
            "compatibility": {key: sorted({k for q, k, _ in CONTRACT.values() if q == key}) for key in AXES},
            "new": {name: {"Q": "offsets", "K": "offset-mix"} for name in NEW[:-1]}
                   | {NEW[-1]: {"Q": "response", "K": "relation-mix"}}}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--basis", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    old = json.loads(args.basis.read_text(encoding="utf-8"))
    args.out.write_text(json.dumps(catalogue(old["global"]["S20"]["basisColsOrder"]), indent=2) + "\n",
                        encoding="utf-8")
