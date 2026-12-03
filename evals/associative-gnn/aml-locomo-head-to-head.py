"""Head-to-head LoCoMo benchmark: Resurface (01_lilysttail) vs NMG HTTP (Base & 3-Tier).

Runs identical /add chunks, identical BGE-small-en-v1.5 embeddings, Recall@20 / @100,
and identical add -> search -> answer -> judge via Magpie auto/deepseek-v4-flash.
Never modifies D:/Github/aml-textual-memory-audit.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

RESURFACE_REPO = Path(r"D:\Github\aml-textual-memory-audit\repos\01_lilysttail__aml-textual-memory")
DEFAULT_DATA = Path(r"D:\Github\.benchmarks\official\OmniMemEval\data\locomo\locomo10.json")
NMG_ROOT = Path(__file__).resolve().parents[2]
BGE_PYTHON = Path(r"D:\Github\.benchmarks\bge-venv\Scripts\python.exe")
LOCKED_CONVS = {"conv-26", "conv-41", "conv-42", "conv-47", "conv-50"}
TIME_RE = re.compile(r"^(\d{1,2}):(\d{2}) (am|pm) on (\d{1,2}) ([A-Za-z]+), (\d{4})$")
MONTHS = {m: i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July", "August",
     "September", "October", "November", "December"], start=1)}

sys.path.insert(0, str(RESURFACE_REPO))
from eval.ruler.answerer import build_answer_prompt, outcome  # noqa: E402
from eval.ruler.judge import REFINED_PROMPT, extract_json_object, normalize_prediction  # noqa: E402


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def parse_session_ms(text: str) -> int | None:
    m = TIME_RE.match((text or "").strip())
    if not m:
        return None
    hour, minute, ampm, day, month, year = m.groups()
    if month not in MONTHS:
        return None
    h = int(hour) % 12 + (12 if ampm == "pm" else 0)
    return int(dt.datetime(int(year), MONTHS[month], int(day), h, int(minute), tzinfo=dt.timezone.utc).timestamp() * 1000)


def split_evidence_ids(raw: list[str]) -> list[str]:
    out: list[str] = []
    for item in raw:
        for part in re.split(r"[;,]", str(item)):
            p = part.strip()
            if p:
                out.append(p)
    return out


def http_request(
    url: str, data: bytes | None, headers: dict[str, str], timeout: float
) -> tuple[int, bytes]:
    target = urlsplit(url)
    if target.scheme not in {"http", "https"} or not target.hostname:
        raise ValueError("Expected an absolute HTTP(S) endpoint")
    if target.username is not None or target.password is not None or target.fragment:
        raise ValueError("HTTP endpoint must not contain credentials or a fragment")
    connection_type = HTTPSConnection if target.scheme == "https" else HTTPConnection
    connection = connection_type(target.hostname, target.port, timeout=timeout)
    path = urlunsplit(("", "", target.path or "/", target.query, ""))
    try:
        connection.request("GET" if data is None else "POST", path, body=data, headers=headers)
        with connection.getresponse() as response:
            body = response.read() if 200 <= response.status < 300 else response.read(2048)
            return response.status, body
    finally:
        connection.close()


def http_json(url: str, payload: dict[str, Any] | None = None, headers: dict[str, str] | None = None, timeout: float = 120.0) -> Any:
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    status, body = http_request(url, data, hdrs, timeout)
    if not 200 <= status < 300:
        raise RuntimeError(f"HTTP {status} on {url}: {body.decode('utf-8', errors='replace')}")
    return json.loads(body.decode("utf-8"))


def wait_health(url: str, proc: subprocess.Popen[bytes], label: str) -> None:
    for _ in range(240):
        if proc.poll() is not None:
            raise RuntimeError(f"{label} exited early with code {proc.returncode}")
        try:
            status, _ = http_request(url, None, {}, 2.0)
        except (OSError, HTTPException):
            status = None
        if status == 200:
            return
        time.sleep(0.25)
    raise RuntimeError(f"{label} health check timed out: {url}")


def load_locomo_conversations(path: Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    convs: list[dict[str, Any]] = []
    questions: list[dict[str, Any]] = []
    excluded_missing = 0
    for idx, sample in enumerate(raw):
        sid = sample.get("sample_id") or f"conv-{idx}"
        conv_obj = sample["conversation"]
        sessions: list[dict[str, Any]] = []
        dia_to_text: dict[str, str] = {}
        dia_to_key: dict[str, tuple[str, str]] = {}
        turn_idx = 1
        while f"session_{turn_idx}" in conv_obj:
            turns = conv_obj[f"session_{turn_idx}"]
            dt_text = conv_obj.get(f"session_{turn_idx}_date_time", "")
            ts_ms = parse_session_ms(dt_text)
            iso_ts = dt.datetime.fromtimestamp(ts_ms / 1000, tz=dt.timezone.utc).isoformat().replace("+00:00", "Z") if ts_ms else None
            day_prefix = iso_ts[:10] if iso_ts else ""
            msgs: list[dict[str, Any]] = []
            for t in turns:
                speaker = str(t.get("speaker") or "user")
                role = "assistant" if speaker == conv_obj.get("speaker_b") else "user"
                text = f"{speaker}: {t.get('text', '')}".strip()
                if t.get("blip_caption"):
                    text = f"{text} [image: {t['blip_caption']}]"
                dia_id = str(t["dia_id"])
                norm = re.sub(r"\s+", " ", text).strip().lower()
                msgs.append({"dia_id": dia_id, "role": role, "content": text, "timestamp": ts_ms, "chat_time": iso_ts})
                dia_to_text[dia_id] = norm
                dia_to_key[dia_id] = (norm, day_prefix)
            sessions.append({"session_id": f"{sid}:s{turn_idx}", "messages": msgs})
            turn_idx += 1
        convs.append({"sample_id": sid, "sessions": sessions, "dia_to_text": dia_to_text, "dia_to_key": dia_to_key})
        for q_i, q in enumerate(sample["qa"]):
            cat = int(q["category"])
            if cat == 5:
                continue
            ev = split_evidence_ids(q.get("evidence") or [])
            if not ev:
                continue
            if any(eid not in dia_to_text for eid in ev):
                excluded_missing += 1
                continue
            ans = q.get("answer")
            if ans is None:
                ans = ""
            questions.append({
                "qid": f"{sid}:q{q_i}",
                "sample_id": sid,
                "category": cat,
                "question": str(q["question"]),
                "answer": str(ans),
                "evidence": ev,
            })
    return convs, questions, excluded_missing


def chunk_messages(msgs: list[dict[str, Any]], max_msgs: int = 20, max_words: int = 2000) -> list[list[dict[str, Any]]]:
    chunks: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    words = 0
    for m in msgs:
        w = len(m["content"].split())
        if cur and (len(cur) >= max_msgs or words + w > max_words):
            chunks.append(cur)
            cur = []
            words = 0
        cur.append(m)
        words += w
    if cur:
        chunks.append(cur)
    return chunks


class ServiceProc:
    def __init__(self, proc: subprocess.Popen[bytes], base_url: str, headers: dict[str, str], log_fh: Any):
        self.proc = proc
        self.base_url = base_url
        self.headers = headers
        self.log_fh = log_fh

    def close(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.log_fh.close()


def start_bge_server(out_dir: Path) -> tuple[ServiceProc, str]:
    port = free_port()
    log_fh = open(out_dir / "bge.log", "w", encoding="utf-8")
    cmd = [
        str(BGE_PYTHON),
        str(NMG_ROOT / "evals" / "omnimemeval" / "bge_server.py"),
        "--host", "127.0.0.1",
        "--port", str(port),
        "--model", "BAAI/bge-m3",
    ]
    env = {**os.environ, "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1"}
    proc = subprocess.Popen(cmd, env=env, stdout=log_fh, stderr=subprocess.STDOUT)
    wait_health(f"http://127.0.0.1:{port}/health", proc, "bge_server")
    return ServiceProc(proc, f"http://127.0.0.1:{port}/v1", {}, log_fh), f"http://127.0.0.1:{port}/v1"


def clear_sqlite(db_path: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        p = Path(f"{db_path}{suffix}")
        if p.exists():
            p.unlink()


def start_resurface(out_dir: Path, name: str, hybrid: bool, bge_url: str | None) -> ServiceProc:
    port = free_port()
    db_path = out_dir / f"{name}.sqlite"
    clear_sqlite(db_path)
    log_fh = open(out_dir / f"{name}.log", "w", encoding="utf-8")
    env = {
        **os.environ,
        "DB_PATH": str(db_path),
        "API_KEY": "bench-key",
        "NEIGHBOUR_CANDIDATES": "1",
        "RECALL_PATHS": "keyword,dense" if hybrid else "keyword",
        "RERANK_ENABLED": "0",
        "EMBED_PROVIDER": "dashscope",
        "DASHSCOPE_API_KEY": "local",
        "DASHSCOPE_DIM": "1024",
        "DASHSCOPE_BASE_URL": bge_url or "http://127.0.0.1:9/v1",
        "DASHSCOPE_BATCH": "10",
    }
    proc = subprocess.Popen(
        [str(BGE_PYTHON), "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(port), "--log-level", "warning"],
        cwd=str(RESURFACE_REPO),
        env=env,
        stdout=log_fh,
        stderr=subprocess.STDOUT,
    )
    wait_health(f"http://127.0.0.1:{port}/health", proc, name)
    return ServiceProc(proc, f"http://127.0.0.1:{port}", {"Authorization": "Bearer bench-key"}, log_fh)


def start_nmg_http(out_dir: Path, name: str, hybrid: bool, bge_url: str | None, associative_tail: bool) -> ServiceProc:
    port = free_port()
    db_path = out_dir / f"{name}.sqlite"
    clear_sqlite(db_path)
    cfg_path = out_dir / f"{name}.http.json"
    cfg = {
        "host": "127.0.0.1",
        "port": port,
        "databasePath": str(out_dir / f"{name}.sqlite"),
        "defaultTopK": 20,
        "preprocessMessages": True,
        "associativeTail": associative_tail,
    }
    cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    log_fh = open(out_dir / f"{name}.log", "w", encoding="utf-8")
    env = {
        **os.environ,
        "NMG_EMBED_BACKFILL_LIMIT": "1024",
        "NMG_EMBED_PROVIDER": "openai" if hybrid else "",
        "NMG_EMBED_BASE_URL": bge_url or "",
        "NMG_EMBED_MODEL": "BAAI/bge-m3",
        "NMG_EMBED_API_KEY": "local",
    }
    if not hybrid:
        env.pop("NMG_EMBED_PROVIDER", None)
        env.pop("NMG_EMBED_BASE_URL", None)
    node_exe = r"C:\nvm4w\nodejs\node.exe"
    if not Path(node_exe).exists():
        node_exe = "node"
    proc = subprocess.Popen(
        [node_exe, "--experimental-strip-types", "src/cli/main.ts", "http", "--config", str(cfg_path)],
        cwd=str(NMG_ROOT),
        env=env,
        stdout=log_fh,
        stderr=subprocess.STDOUT,
    )
    wait_health(f"http://127.0.0.1:{port}/health", proc, name)
    return ServiceProc(proc, f"http://127.0.0.1:{port}", {}, log_fh)


def ingest_resurface(svc: ServiceProc, convs: list[dict[str, Any]]) -> dict[str, str]:
    rec_to_dia: dict[str, str] = {}
    for conv in convs:
        uid = f"eval:locomo:{conv['sample_id']}"
        for sess in conv["sessions"]:
            for c_i, chunk in enumerate(chunk_messages(sess["messages"])):
                req_id = f"{sess['session_id']}:b{c_i}"
                msgs = [
                    {"role": m["role"], "content": m["content"], **({"timestamp": m["timestamp"]} if m["timestamp"] else {})}
                    for m in chunk
                ]
                http_json(f"{svc.base_url}/add", {"request_id": req_id, "user_id": uid, "session_id": sess["session_id"], "messages": msgs}, svc.headers)
                for m_i, m in enumerate(chunk):
                    rec_to_dia[f"{req_id}#{m_i}"] = m["dia_id"]
    return rec_to_dia


def ingest_nmg(svc: ServiceProc, convs: list[dict[str, Any]]) -> None:
    for conv in convs:
        uid = f"eval:locomo:{conv['sample_id']}"
        for sess in conv["sessions"]:
            for c_i, chunk in enumerate(chunk_messages(sess["messages"])):
                req_id = f"{sess['session_id']}:b{c_i}"
                msgs = [
                    {"role": m["role"], "content": m["content"], **({"timestamp": m["timestamp"]} if m["timestamp"] else {})}
                    for m in chunk
                ]
                http_json(f"{svc.base_url}/add", {"request_id": req_id, "user_id": uid, "session_id": sess["session_id"], "messages": msgs}, svc.headers)


def hit_text(hit: dict[str, Any]) -> str:
    kind = hit.get("kind")
    if kind == "search_candidate":
        return str(hit["preview"])
    if kind == "associative_cue":
        return str(hit["cue"])
    return str(hit.get("content", ""))


def match_dia_ids(
    hits: list[dict[str, Any]],
    is_resurface: bool,
    rec_to_dia: dict[str, str],
    dia_to_key: dict[str, tuple[str, str]],
) -> list[str | None]:
    if is_resurface:
        out: list[str | None] = []
        for h in hits:
            hid = str(h["id"])
            if "#nb" in hid:
                hid = hid.split("#nb", 1)[1]
            out.append(rec_to_dia.get(hid))
        return out
    key_to_dias: dict[tuple[str, str], list[str]] = {}
    text_to_dias: dict[str, list[str]] = {}
    for dia_id, (norm, day) in dia_to_key.items():
        key_to_dias.setdefault((norm, day), []).append(dia_id)
        text_to_dias.setdefault(norm, []).append(dia_id)
    out = []
    for h in hits:
        raw = re.sub(r"\s+", " ", str(h.get("raw_content") or hit_text(h))).strip().lower()
        day = str(h.get("eventTime", h.get("event_time")) or "")[:10]
        dias = key_to_dias.get((raw, day)) or text_to_dias.get(raw)
        if not dias and h.get("kind") in {"search_candidate", "associative_cue"} and raw.endswith("…"):
            prefix = raw[:-1].rstrip()
            matches = [dia for dia, (text, date) in dia_to_key.items()
                       if prefix and text.startswith(prefix) and (not day or date == day)]
            dias = matches if len(matches) == 1 else None
        out.append(dias[0] if dias else None)
    return out


def score_retrieval(rows: list[dict[str, Any]]) -> dict[str, Any]:
    n = len(rows) or 1
    found = [r for r in rows if r["first_rank"] is not None]
    out: dict[str, Any] = {
        "questions": len(rows),
        "hit_rate": round(len(found) / n, 4),
        "evidence_recall": round(sum(r["found_n"] / r["n_gold"] for r in rows) / n, 4),
        "all_evidence_rate": round(sum(1 for r in rows if r["found_n"] == r["n_gold"]) / n, 4),
        "mrr": round((sum(1.0 / r["first_rank"] for r in found) / len(found)) if found else 0.0, 4),
        "mean_chars": round(sum(r["chars"] for r in rows) / n, 1),
        "mean_latency_ms": round(sum(r["latency_ms"] for r in rows) / n, 2),
    }
    by_cat: dict[str, Any] = {}
    for cat in sorted({r["category"] for r in rows}):
        sub = [r for r in rows if r["category"] == cat]
        m = len(sub)
        f = [r for r in sub if r["first_rank"] is not None]
        by_cat[f"cat_{cat}"] = {
            "n": m,
            "hit_rate": round(len(f) / m, 4),
            "evidence_recall": round(sum(r["found_n"] / r["n_gold"] for r in sub) / m, 4),
            "all_evidence_rate": round(sum(1 for r in sub if r["found_n"] == r["n_gold"]) / m, 4),
        }
    out["by_category"] = by_cat
    return out


def run_retrieval_arm(
    arm_name: str,
    svc: ServiceProc,
    is_resurface: bool,
    rec_to_dia: dict[str, str],
    convs_by_id: dict[str, dict[str, Any]],
    questions: list[dict[str, Any]],
    top_k: int,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    rows: list[dict[str, Any]] = []
    t_start = time.perf_counter()
    for q in questions:
        uid = f"eval:locomo:{q['sample_id']}"
        t0 = time.perf_counter()
        res = http_json(f"{svc.base_url}/search", {"query": q["question"], "user_id": uid, "top_k": top_k}, svc.headers)
        dt_ms = (time.perf_counter() - t0) * 1000
        hits = [hit for hit in res.get("data", []) if hit.get("kind") != "tessera"]
        mapped = match_dia_ids(hits, is_resurface, rec_to_dia, convs_by_id[q["sample_id"]]["dia_to_key"])
        gold = set(q["evidence"])
        found_set: set[str] = set()
        first_rank: int | None = None
        for pos, dia in enumerate(mapped, start=1):
            if dia and dia in gold:
                found_set.add(dia)
                if first_rank is None:
                    first_rank = pos
        rows.append({
            "arm": arm_name,
            "top_k": top_k,
            "qid": q["qid"],
            "sample_id": q["sample_id"],
            "category": q["category"],
            "question": q["question"],
            "gold_answer": q["answer"],
            "n_gold": len(gold),
            "found_n": len(found_set),
            "first_rank": first_rank,
            "chars": sum(len(hit_text(h)) for h in hits),
            "latency_ms": round(dt_ms, 2),
            "contexts": [hit_text(h) for h in hits],
        })
    summary = score_retrieval(rows)
    summary["wall_s"] = round(time.perf_counter() - t_start, 2)
    return summary, rows


class QaCache:
    def __init__(self, path: Path):
        self.lock = threading.Lock()
        self.conn = sqlite3.connect(str(path), check_same_thread=False)
        self.conn.execute("CREATE TABLE IF NOT EXISTS qa_cache (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
        self.conn.commit()

    def get(self, key: str) -> dict[str, Any] | None:
        with self.lock:
            row = self.conn.execute("SELECT v FROM qa_cache WHERE k=?", (key,)).fetchone()
            return json.loads(row[0]) if row else None

    def set(self, key: str, val: dict[str, Any]) -> None:
        with self.lock:
            self.conn.execute("INSERT OR REPLACE INTO qa_cache VALUES (?, ?)", (key, json.dumps(val)))
            self.conn.commit()

    def close(self) -> None:
        with self.lock:
            self.conn.close()


def call_llm(base_url: str, api_key: str, model: str, prompt: str, max_tokens: int, cache: QaCache, salt: str) -> dict[str, Any]:
    body = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0,
        "max_tokens": max_tokens,
        "reasoning_effort": "none",
        "stream": False,
    }
    key = hashlib.sha256(f"{salt}|{base_url}|{json.dumps(body)}".encode("utf-8")).hexdigest()
    hit = cache.get(key)
    if hit is not None:
        return hit
    last_err = ""
    for attempt in range(6):
        try:
            payload = http_json(
                f"{base_url.rstrip('/')}/chat/completions",
                body,
                {"Authorization": f"Bearer {api_key}"},
                timeout=90.0,
            )
            choice = payload["choices"][0]
            out = {
                "text": (choice["message"].get("content") or "").strip(),
                "finish_reason": choice.get("finish_reason"),
                "usage": payload.get("usage") or {},
            }
            cache.set(key, out)
            return out
        except Exception as err:
            last_err = str(err)
            time.sleep(1.0 * (attempt + 1))
    raise RuntimeError(f"LLM failed: {last_err}")


def answer_and_judge_row(row: dict[str, Any], base_url: str, api_key: str, model: str, cache: QaCache) -> dict[str, Any]:
    a_prompt = build_answer_prompt(row["contexts"], row["question"])
    ans_res = call_llm(base_url, api_key, model, a_prompt, 256, cache, "ans:v1")
    pred = ans_res["text"]
    cleaned = normalize_prediction(pred)
    j_score: int | None = None
    j_trunc = False
    if not cleaned:
        j_score = 0
    elif cleaned == row["gold_answer"]:
        j_score = 1
    else:
        j_prompt = REFINED_PROMPT.format(question=row["question"], gold_answer=row["gold_answer"], generated_answer=cleaned)
        j_res = call_llm(base_url, api_key, model, j_prompt, 256, cache, "judge:v1")
        j_trunc = j_res.get("finish_reason") == "length"
        try:
            payload = json.loads(extract_json_object(j_res["text"]))
            j_score = 1 if str(payload.get("label", "")).strip().upper() == "CORRECT" else 0
        except Exception:
            j_score = None
    return {
        "arm": row["arm"],
        "top_k": row["top_k"],
        "qid": row["qid"],
        "sample_id": row["sample_id"],
        "category": row["category"],
        "question": row["question"],
        "gold_answer": row["gold_answer"],
        "predicted": pred,
        "outcome": outcome(pred, j_score),
        "correct": 1 if j_score == 1 else 0,
        "truncated": ans_res.get("finish_reason") == "length" or j_trunc,
        "found_n": row["found_n"],
        "n_gold": row["n_gold"],
    }


def summarize_qa(qa_rows: list[dict[str, Any]]) -> dict[str, Any]:
    n = len(qa_rows) or 1
    by_cat: dict[str, Any] = {}
    for cat in sorted({r["category"] for r in qa_rows}):
        sub = [r for r in qa_rows if r["category"] == cat]
        m = len(sub) or 1
        by_cat[f"cat_{cat}"] = {"n": len(sub), "accuracy": round(sum(r["correct"] for r in sub) / m, 4)}
    return {
        "questions": len(qa_rows),
        "accuracy": round(sum(r["correct"] for r in qa_rows) / n, 4),
        "not_found": sum(1 for r in qa_rows if r["outcome"] == "not_found"),
        "made_up": sum(1 for r in qa_rows if r["outcome"] == "made_up"),
        "truncated": sum(1 for r in qa_rows if r["truncated"]),
        "by_category": by_cat,
    }


def run_retrieval_suite(out_dir: Path, convs: list[dict[str, Any]], convs_by_id: dict[str, dict[str, Any]], questions: list[dict[str, Any]]) -> dict[tuple[str, int], list[dict[str, Any]]]:
    bge_proc, bge_url = start_bge_server(out_dir)
    procs: list[ServiceProc] = [bge_proc]
    retrieval_summary: dict[str, Any] = {}
    all_rows: dict[tuple[str, int], list[dict[str, Any]]] = {}
    arms_spec = [
        ("resurface_lexical", True, False, False),
        ("nmg_lexical", False, False, False),
        ("resurface_hybrid", True, True, False),
        ("nmg_hybrid_base", False, True, False),
        ("nmg_hybrid_3tier", False, True, True),
    ]
    try:
        for arm_name, is_res, hybrid, tail in arms_spec:
            svc = start_resurface(out_dir, arm_name, hybrid, bge_url) if is_res else start_nmg_http(out_dir, arm_name, hybrid, bge_url, tail)
            procs.append(svc)
            t0 = time.perf_counter()
            rec_to_dia = ingest_resurface(svc, convs) if is_res else (ingest_nmg(svc, convs) or {})
            print(f"[{arm_name}] ingested in {time.perf_counter() - t0:.1f}s", flush=True)
            for top_k in (20, 100):
                summary, rows = run_retrieval_arm(arm_name, svc, is_res, rec_to_dia, convs_by_id, questions, top_k)
                retrieval_summary[f"{arm_name}@{top_k}"] = summary
                all_rows[(arm_name, top_k)] = rows
                print(f"  @{top_k}: hit={summary['hit_rate']:.4f} ev_rec={summary['evidence_recall']:.4f} all={summary['all_evidence_rate']:.4f} mrr={summary['mrr']:.4f} chars={summary['mean_chars']}", flush=True)
            svc.close()
    finally:
        for p in procs:
            p.close()
    (out_dir / "retrieval_summary.json").write_text(json.dumps(retrieval_summary, indent=2), encoding="utf-8")
    serializable_rows = {f"{k[0]}@{k[1]}": v for k, v in all_rows.items()}
    (out_dir / "retrieval_rows.json").write_text(json.dumps(serializable_rows, ensure_ascii=False), encoding="utf-8")
    return all_rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=str(DEFAULT_DATA))
    ap.add_argument("--out", default=str(NMG_ROOT / ".benchmarks/results/aml-vs-nmg-20261128"))
    ap.add_argument("--qa-subset", choices=("none", "smoke20", "locked", "all"), default="locked")
    ap.add_argument("--reuse-retrieval", action="store_true")
    ap.add_argument("--base-url", default="http://127.0.0.1:3425/v1")
    ap.add_argument("--api-key", default="magpie")
    ap.add_argument("--model", default="auto/deepseek-v4-flash")
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()

    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    convs, questions, excluded_missing = load_locomo_conversations(Path(args.data))
    convs_by_id = {c["sample_id"]: c for c in convs}
    print(f"Loaded {len(convs)} conversations, {len(questions)} valid Cat 1-4 questions (excluded {excluded_missing} missing-evidence)", flush=True)

    rows_path = out_dir / "retrieval_rows.json"
    if args.reuse_retrieval and rows_path.exists():
        raw_rows = json.loads(rows_path.read_text(encoding="utf-8"))
        all_rows = {(k.rsplit("@", 1)[0], int(k.rsplit("@", 1)[1])): v for k, v in raw_rows.items()}
        print(f"Reused retrieval rows from {rows_path}", flush=True)
    else:
        all_rows = run_retrieval_suite(out_dir, convs, convs_by_id, questions)

    if args.qa_subset == "none":
        return

    if args.qa_subset == "smoke20":
        qa_qids = {q["qid"] for cat in (1, 2, 3, 4) for q in [x for x in questions if x["category"] == cat][:5]}
    elif args.qa_subset == "locked":
        qa_qids = {q["qid"] for q in questions if q["sample_id"] in LOCKED_CONVS}
    else:
        qa_qids = {q["qid"] for q in questions}

    qa_arms = ("resurface_hybrid", "nmg_hybrid_base", "nmg_hybrid_3tier")
    qa_summary: dict[str, Any] = {}
    cache = QaCache(out_dir / "qa_cache.sqlite")
    try:
        with open(out_dir / "qa_rows.jsonl", "w", encoding="utf-8") as qf:
            for arm_name in qa_arms:
                for top_k in (20, 100):
                    subset = [r for r in all_rows[(arm_name, top_k)] if r["qid"] in qa_qids]
                    results: list[dict[str, Any]] = []
                    with ThreadPoolExecutor(max_workers=args.workers) as pool:
                        futs = [pool.submit(answer_and_judge_row, row, args.base_url, args.api_key, args.model, cache) for row in subset]
                        for fut in as_completed(futs):
                            res = fut.result()
                            results.append(res)
                            qf.write(json.dumps(res, ensure_ascii=False) + "\n")
                    summary = summarize_qa(results)
                    qa_summary[f"{arm_name}@{top_k}"] = summary
                    print(f"[QA {arm_name}@{top_k}] n={summary['questions']} acc={summary['accuracy']:.4f} not_found={summary['not_found']} made_up={summary['made_up']} trunc={summary['truncated']}", flush=True)
    finally:
        cache.close()
    (out_dir / "qa_summary.json").write_text(json.dumps(qa_summary, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
