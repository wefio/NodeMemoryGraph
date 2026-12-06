"""Typed offline QKV expression generation over frozen candidate responses."""
from dataclasses import dataclass
from itertools import combinations, product

import numpy as np
from scipy.sparse import csr_matrix, hstack

from qkv_catalog import CONTRACT
from qkv_replay import NEW, REBUILT
from unified_tensor import NAMES


# Source semantics survive projection to a common candidate-aligned score axis.
SOURCE = {
    "attributes": ("attributes", "self", "compare"),
    "fields": ("termFrequency", "self", "equal"),
    "positions": ("termPosition", "self", "equal"),
    "intervals": ("intervals", "self", "intersection"),
    "anchors": ("relations", "anchors", "index"),
    "neighbors": ("termFrequency", "turn", "equal"),
    "response": ("semantic", "relation", "dot"),
    "selected": ("selection", "selected", "intersection"),
    "chunks": ("semantic", "self", "dot"),
    "fts": ("index", "corpus", "match"),
    "offsets": ("termFrequency", "offset", "equal"),
}
# Input and output shapes are axes, independent of candidate count.
OPERATORS = {
    "input": {"inputs": [], "output": ["candidate"], "linear": True},
    "offset": {"inputs": [["candidate"]], "output": ["candidate"], "linear": True,
               "parameters": ["signed offset weights", "absolute active mass or no normalization"]},
    "relation": {"inputs": [["candidate"]], "output": ["candidate"], "linear": True,
                 "parameters": ["fixed sparse relation"]},
    "saturate": {"inputs": [["candidate"]], "output": ["candidate"], "linear": False,
                 "parameters": ["positive scale", "signed response allowed"]},
    "multiply": {"inputs": [["candidate"], ["candidate"]], "output": ["candidate"], "linear": False},
    "subtract": {"inputs": [["candidate"], ["candidate"]], "output": ["candidate"], "linear": True},
    "max": {"inputs": [["candidate"], ["candidate"]], "output": ["candidate"], "linear": False},
    "zero": {"inputs": [], "output": ["candidate"], "linear": True},
}


@dataclass(frozen=True, order=True)
class Expr:
    op: str
    args: tuple = ()
    params: tuple = ()


def _validate_input_params(params):
    if len(params) != 1 or params[0] not in NAMES + NEW or params[0].startswith("dynamic."):
        raise ValueError("A static candidate response is required")


def _validate_offset_params(params):
    if (len(params) != 3 or params[0] not in ("past", "future", "signed")
            or params[1] not in (4, 16, "full") or type(params[2]) is not bool):
        raise ValueError("Invalid offset kernel")


def _validate_relation_params(params):
    if params not in (("turn",), ("time",), ("node",), ("session",)):
        raise ValueError("Unknown relation")


def _validate_saturate_params(params):
    if len(params) != 1 or not np.isfinite(params[0]) or params[0] <= 0:
        raise ValueError("Saturation needs a finite positive scale")


_PARAM_VALIDATORS = {
    "input": _validate_input_params,
    "offset": _validate_offset_params,
    "relation": _validate_relation_params,
    "saturate": _validate_saturate_params,
}


def expression(op, *args, params=()):
    if op not in OPERATORS or len(args) != len(OPERATORS[op]["inputs"]):
        raise ValueError("Unknown operator or incompatible arity")
    if not all(isinstance(arg, Expr) and OPERATORS[arg.op]["output"] == ax
               for arg, ax in zip(args, OPERATORS[op]["inputs"], strict=True)):
        raise ValueError("Incompatible response axes")
    validator = _PARAM_VALIDATORS.get(op)
    if validator is not None:
        validator(params)
    if op in ("max", "multiply"):
        args = tuple(sorted(args))
    if op == "max" and args[0] == args[1]:
        return args[0]
    if op == "subtract" and args[0] == args[1]:
        return Expr("zero")
    return Expr(op, args, params)


CHANNELS = ("neighbor.single", "vector", "coverage", "proximity", "event.queryCoverage",
            "mentions.endpoints")


def match_contract(name):
    q, _, _ = CONTRACT[name]
    data, address, matching = SOURCE[q]
    if q == "intervals":
        data, measure = name.split(".")
        matching = {
            "endpoints": "distance", "cutoff": "compare", "queryCoverage": "intersection",
            "recordCoverage": "intersection",
        }.get(measure, "equal")
    if name in ("neighbor.arnoldi1", "neighbor.arnoldi2", "neighbor.hop1", "neighbor.hop2",
                "neighbor.separateHop1", "neighbor.jointHop1"):
        data, matching = "termFrequency", "equal"
    return data, address, matching


def generate():
    """Enumerate a finite staged grammar, retaining all syntactic aliases."""
    source = [expression("input", params=(name,)) for name in CHANNELS]
    all_graphs = []
    for a, side, width, normalize in product(source, ("past", "future", "signed"), (4, 16, "full"),
                                             (True, False)):
        all_graphs.append(expression("offset", a, params=(side, width, normalize)))
    for a, route in product(source, ("turn", "time", "node", "session")):
        all_graphs.append(expression("relation", a, params=(route,)))
    for a in source:
        sat = expression("saturate", a, params=(0.125,))
        all_graphs += [expression("relation", sat, params=("turn",)),
                       expression("saturate", expression("relation", a, params=("turn",)), params=(0.125,))]
        for outer, inner in (("time", "turn"), ("turn", "time")):
            all_graphs.append(expression("relation", expression("relation", a, params=(inner,)), params=(outer,)))
    for a, b in combinations(source, 2):
        all_graphs.extend(expression(op, x, y) for op in ("multiply", "max", "subtract")
                          for x, y in ((a, b), (b, a)))
    return all_graphs


def ancestry(expr):
    if expr.op == "input":
        name = expr.params[0]
        _, k, _ = CONTRACT[name]
        d, address, match = match_contract(name)
        tags = {f"D:{d}", f"A:{address}", f"M:{match}", f"K:{k}"}
        if d in ("event", "mentions"):
            tags.add("M-family:interval")
        return tags
    tags = set().union(*(ancestry(arg) for arg in expr.args))
    tags.add(f"K:{expr.op}")
    if expr.op == "relation":
        tags.add(f"A:{expr.params[0]}")
    if expr.op == "offset":
        side, width, normalize = expr.params
        tags.update(("A:offset", f"family:{side}", f"window:{width}", f"normalize:{normalize}"))
    if len(expr.args) > 1:
        tags.add("interaction")
    if any(arg.op != "input" for arg in expr.args):
        tags.update(("multistage", "order:" + expr.op + "After" + expr.args[0].op.title()))
    return tags


def offset_weights(offsets, params):
    side, width, _ = params
    weight = {"past": offsets < 0, "future": offsets > 0, "signed": np.sign(offsets)}[side]
    return weight if width == "full" else weight * (abs(offsets) <= width)


class Plan:
    """Compile boundary-normalized kernels once and batch unary contractions."""
    def __init__(self, graphs, match):
        self.size = match.size
        self.graphs = tuple(dict.fromkeys(graphs))
        self.inputs = tuple(dict.fromkeys(g.args[0] for g in self.graphs if g.op == "offset"))
        self.taps = tuple(dict.fromkeys(g.params for g in self.graphs if g.op == "offset"))
        weights = np.asarray([offset_weights(match.offsets, p) for p in self.taps], dtype=float)
        mask = match.mask
        self.plans = []
        for tap, w in zip(self.taps, weights, strict=True):
            i, d = np.nonzero(mask & (w != 0))
            v = w[d]
            if tap[2]:
                v = v / np.bincount(i, weights=abs(v), minlength=match.size)[i]
            self.plans.append(csr_matrix((v, (i, match.indices[i, d])), shape=(match.size, match.size)))

    def fuse_offsets(self, weights):
        """Compile fixed coefficients indexed by (tap, input) into one CSR map."""
        weights = np.asarray(weights, dtype=float)
        if not self.plans or weights.shape != (len(self.taps), len(self.inputs)):
            raise ValueError("Weights must cover the compiled offset bank")
        by_channel = [
            sum((w * op for w, op in zip(col, self.plans, strict=True) if w != 0),
                start=csr_matrix(self.plans[0].shape))
            for col in weights.T
        ]
        return hstack(by_channel, format="csr")

    def execute(self, responses, relations):
        cache = {}
        if self.inputs:
            channels = np.column_stack([responses[g.params[0]] for g in self.inputs])
            for tap, op in zip(self.taps, self.plans, strict=True):
                bank = op @ channels
                cache.update({Expr("offset", (g,), tap): bank[:, j] for j, g in enumerate(self.inputs)})

        def value(g):
            if g in cache:
                return cache[g]
            args = [value(arg) for arg in g.args]
            if g.op == "input":
                result = responses[g.params[0]]
            elif g.op == "relation":
                result = relations[g.params[0]] @ args[0]
            elif g.op == "saturate":
                result = args[0] / (g.params[0] + abs(args[0]))
            elif g.op == "zero":
                result = np.zeros(self.size)
            else:
                result = {"multiply": np.multiply, "subtract": np.subtract, "max": np.maximum}[g.op](*args)
            cache[g] = result
            return result

        return np.column_stack([value(g) for g in self.graphs]) if self.graphs else np.empty((self.size, 0))


def declared_graphs():
    """Keep exact legacy ownership explicit where capture lacks raw match inputs."""
    records = {}
    for name in NAMES:
        _, k, params = CONTRACT[name]
        d, a, m = match_contract(name)
        records[name] = {"D": d, "A": a, "M": m, "K": k, "parameter": params,
                         "executor": "QKV replay" if name in REBUILT else "legacy or capture",
                         "output": "candidate × selected state" if d == "selection" else "candidate"}
    for i, name in enumerate(NEW):
        records[name] = {"D": "response", "A": "offset" if i < 8 else "relation", "M": "index",
                         "K": "contract", "parameter": name, "executor": "QKV replay",
                         "output": "candidate"}
    return records
