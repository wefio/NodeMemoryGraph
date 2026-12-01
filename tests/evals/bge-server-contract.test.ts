import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const gpuPython = resolve(repoRoot, ".benchmarks", "bge-venv", "Scripts", "python.exe");
const python = existsSync(gpuPython)
  ? gpuPython
  : (process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3"));

test("BGE has one Python service entrypoint with explicit device policy", () => {
  const canonical = resolve(repoRoot, "evals", "omnimemeval", "bge_server.py");
  const obsolete = resolve(repoRoot, "evals", "omnimemeval", "bge-server.py");

  assert.equal(existsSync(canonical), true);
  assert.equal(existsSync(obsolete), false);

  const result = spawnSync(
    python,
    [
      "-c",
      [
        "from evals.omnimemeval.bge_server import embedding_value, model_options, parse_args, select_device",
        "from base64 import b64decode",
        "from struct import pack",
        "class Vector:",
        "    def astype(self, dtype, copy):",
        "        assert (dtype, copy) == ('<f4', False)",
        "        return self",
        "    def tobytes(self): return pack('<ff', 0.25, -0.5)",
        "    def tolist(self): return [0.25, -0.5]",
        "assert embedding_value(Vector(), 'float') == [0.25, -0.5]",
        "assert b64decode(embedding_value(Vector(), 'base64')) == pack('<ff', 0.25, -0.5)",
        "assert select_device(None, True) == 'cuda'",
        "assert select_device(None, False) == 'cpu'",
        "assert select_device('cpu', True) == 'cpu'",
        "assert select_device('cuda', True) == 'cuda'",
        "assert parse_args([]).dtype == 'float32'",
        "assert parse_args(['--dtype', 'float16']).dtype == 'float16'",
        "assert model_options('cuda', 'float16') == {'dtype': 'float16'}",
        "assert model_options('cpu', 'float32') == {}",
        "try:",
        "    model_options('cpu', 'float16')",
        "except RuntimeError:",
        "    pass",
        "else:",
        "    raise AssertionError('float16 requires CUDA')",
        "try:",
        "    select_device('cuda', False)",
        "except RuntimeError:",
        "    pass",
        "else:",
        "    raise AssertionError('explicit cuda must not silently fall back')",
      ].join("\n"),
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("BGE token budget honors both caps and returns vectors in input order", () => {
  const result = spawnSync(
    python,
    [
      "-c",
      [
        "import os",
        "from evals.omnimemeval.bge_server import encode_texts, parse_args",
        "os.environ.pop('BGE_MAX_PADDED_TOKENS', None)",
        "assert parse_args([]).max_padded_tokens == 0",
        "os.environ['BGE_MAX_PADDED_TOKENS'] = '7'",
        "assert parse_args([]).max_padded_tokens == 7",
        "assert parse_args(['--max-padded-tokens','6']).max_padded_tokens == 6",
        "try:",
        "    parse_args(['--max-padded-tokens','-1'])",
        "except SystemExit as error:",
        "    assert error.code == 2",
        "else:",
        "    raise AssertionError('expected invalid token budget to be rejected')",
        "class Model:",
        "    max_seq_length = 20",
        "    def __init__(self): self.calls = []",
        "    def tokenizer(self, texts, **kwargs):",
        "        assert kwargs == dict(padding=False, truncation=True, max_length=20)",
        "        return {'input_ids': [[0]*len(text) for text in texts]}",
        "    def encode(self, texts, **kwargs):",
        "        self.calls.append((texts, kwargs['batch_size']))",
        "        return [text.upper() for text in texts]",
        "texts = ['a','long','bb','0123456789','c']",
        "model = Model()",
        "assert encode_texts(model, texts, 2, 6) == [s.upper() for s in texts]",
        "assert model.calls == [(['0123456789'],1), (['long'],1), (['bb','a'],2), (['c'],1)]",
        "model.calls.clear()",
        "assert encode_texts(model, texts, 2, 0) == [s.upper() for s in texts]",
        "assert model.calls == [(texts,2)]",
      ].join("\n"),
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("legacy retrieval benchmark is absent from the active entry points", () => {
  assert.equal(existsSync(resolve(repoRoot, "evals", "retrieval", "bench.sh")), false);
  assert.equal(existsSync(resolve(repoRoot, "evals", "retrieval", "run.ts")), false);
  const packageJson = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.equal(packageJson.scripts["eval:retrieval"], undefined);
});
