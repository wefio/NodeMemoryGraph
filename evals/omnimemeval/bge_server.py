"""Single local OpenAI-compatible BGE embedding service entrypoint.

When ``--device`` is omitted, CUDA is used when the current Python environment
can see it and CPU is used otherwise. Pass ``--device cpu`` or
``--device cuda`` to force a device; explicit CUDA never silently falls back.
"""

from __future__ import annotations

import argparse
from base64 import b64encode
from contextlib import asynccontextmanager
from dataclasses import dataclass
import os
import sys
from typing import Any

if __package__:
    from .embedding_batcher import EmbeddingBatcher, EmbeddingQueueFull
else:
    from embedding_batcher import EmbeddingBatcher, EmbeddingQueueFull


@dataclass(frozen=True)
class ServerConfig:
    host: str
    port: int
    model: str
    requested_device: str | None
    max_batch_texts: int
    max_queue_requests: int
    batch_wait_ms: float
    encode_batch_size: int
    dtype: str = "float32"
    max_padded_tokens: int = 0


def select_device(requested: str | None, cuda_available: bool) -> str:
    """Resolve an omitted, CPU, or CUDA device request without hidden fallback."""
    if requested is None:
        return "cuda" if cuda_available else "cpu"
    if requested == "cpu":
        return "cpu"
    if requested == "cuda":
        if not cuda_available:
            raise RuntimeError(
                "--device cuda was requested, but CUDA is unavailable in this Python environment"
            )
        return "cuda"
    raise ValueError("device must be cpu or cuda")


def parse_args(argv: list[str] | None = None) -> ServerConfig:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.environ.get("BGE_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("BGE_PORT", "8000")))
    parser.add_argument(
        "--model",
        default=os.environ.get("BGE_MODEL", "BAAI/bge-small-en-v1.5"),
    )
    parser.add_argument(
        "--device",
        choices=("cpu", "cuda"),
        default=os.environ.get("BGE_DEVICE") or None,
        help="force cpu or cuda; omit to select CUDA when available",
    )
    parser.add_argument(
        "--max-batch-texts",
        type=int,
        default=int(os.environ.get("BGE_MAX_BATCH_TEXTS", "256")),
    )
    parser.add_argument(
        "--max-queue-requests",
        type=int,
        default=int(os.environ.get("BGE_MAX_QUEUE_REQUESTS", "256")),
    )
    parser.add_argument(
        "--batch-wait-ms",
        type=float,
        default=float(os.environ.get("BGE_BATCH_WAIT_MS", "5")),
    )
    parser.add_argument(
        "--encode-batch-size",
        type=int,
        default=int(os.environ.get("BGE_ENCODE_BATCH_SIZE", "64")),
    )
    parser.add_argument(
        "--max-padded-tokens",
        type=int,
        default=os.environ.get("BGE_MAX_PADDED_TOKENS", "0"),
        help="maximum padded tokens per model microbatch; 0 disables length grouping",
    )
    parser.add_argument(
        "--dtype",
        choices=("float32", "float16"),
        default="float32",
        help="model precision; float16 requires CUDA",
    )
    args = parser.parse_args(argv)
    if (
        args.port < 1
        or args.max_batch_texts < 1
        or args.max_queue_requests < 1
        or args.encode_batch_size < 1
        or args.batch_wait_ms < 0
        or args.max_padded_tokens < 0
    ):
        parser.error(
            "port and batch sizes must be positive; batch wait and token budget must be non-negative"
        )
    return ServerConfig(
        host=args.host,
        port=args.port,
        model=args.model,
        requested_device=args.device,
        max_batch_texts=args.max_batch_texts,
        max_queue_requests=args.max_queue_requests,
        batch_wait_ms=args.batch_wait_ms,
        encode_batch_size=args.encode_batch_size,
        dtype=args.dtype,
        max_padded_tokens=args.max_padded_tokens,
    )


def model_options(device: str, dtype: str) -> dict[str, str]:
    if dtype == "float32":
        return {}
    if dtype == "float16" and device == "cuda":
        return {"dtype": dtype}
    raise RuntimeError("float16 requires CUDA")


def embedding_value(vector: Any, encoding: str) -> list[float] | str:
    if encoding == "base64":
        return b64encode(vector.astype("<f4", copy=False).tobytes()).decode("ascii")
    return vector.tolist()


def encode_texts(
    model: Any, texts: list[str], batch_size: int, max_padded_tokens: int
) -> Any:
    options = {"normalize_embeddings": True, "show_progress_bar": False}
    if not texts:
        return []
    if not max_padded_tokens or len(texts) == 1:
        return model.encode(texts, batch_size=batch_size, **options)

    token_ids = model.tokenizer(
        texts, padding=False, truncation=True, max_length=model.max_seq_length
    )["input_ids"]
    lengths = [len(ids) for ids in token_ids]
    order = sorted(range(len(texts)), key=lambda index: -lengths[index])
    result = [None] * len(texts)
    offset = 0
    while offset < len(order):
        longest = max(1, lengths[order[offset]])
        # Send an over-budget document alone, with the same model truncation as before.
        count = max(1, min(batch_size, max_padded_tokens // longest))
        group = order[offset : offset + count]
        vectors = model.encode([texts[index] for index in group], batch_size=len(group), **options)
        for index, vector in zip(group, vectors, strict=True):
            result[index] = vector
        offset += len(group)
    return result


def create_app(config: ServerConfig) -> Any:
    import torch
    from fastapi import FastAPI, HTTPException
    from sentence_transformers import SentenceTransformer

    device = select_device(config.requested_device, torch.cuda.is_available())
    print(
        f"[bge-server] python={sys.executable} torch={torch.__version__} "
        f"device={device} model={config.model} dtype={config.dtype}",
        flush=True,
    )
    model = SentenceTransformer(
        config.model, device=device, model_kwargs=model_options(device, config.dtype)
    )

    def encode_batch(texts: list[str]):
        # An empty batch reaches the tokenizer as an empty text list and raises
        # TypeError inside sentence-transformers, which surfaces as a 500 for
        # every request sharing that batch. An empty encode is a no-op, not an
        # error, so return no vectors instead of failing the callers.
        if not texts:
            return []
        try:
            return encode_texts(model, texts, config.encode_batch_size, config.max_padded_tokens)
        except TypeError:
            # Diagnostic: the tokenizer rejects the batch even though every
            # element is a str, so isolate the offending elements by encoding
            # each one alone and reporting the first few that fail.
            offenders = []
            for index, text in enumerate(texts):
                surrogate = any(0xD800 <= ord(ch) <= 0xDFFF for ch in text)
                if surrogate:
                    offenders.append((index, "surrogate", repr(text[:60])))
                    continue
                try:
                    model.encode([text], show_progress_bar=False)
                except Exception as error:
                    offenders.append((index, type(error).__name__, repr(text[:60])))
                if len(offenders) >= 5:
                    break
            print(
                f"[bge-server] encode rejected batch={len(texts)} offenders={offenders}",
                flush=True,
            )
            raise

    batcher = EmbeddingBatcher(
        encode_batch,
        max_batch_texts=config.max_batch_texts,
        max_queue_requests=config.max_queue_requests,
        batch_wait_ms=config.batch_wait_ms,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await batcher.start()
        try:
            yield
        finally:
            await batcher.close()

    app = FastAPI(title="bge-embed", lifespan=lifespan)

    @app.post("/embeddings")
    @app.post("/v1/embeddings")
    async def embed(payload: dict[str, Any]) -> dict[str, Any]:
        encoding = payload.get("encoding_format", "float")
        if encoding not in ("float", "base64"):
            raise HTTPException(status_code=400, detail="unsupported encoding_format")
        inputs = payload.get("input")
        texts = [inputs] if isinstance(inputs, str) else inputs
        if not isinstance(texts, list) or not texts or not all(
            isinstance(text, str) and text for text in texts
        ):
            raise HTTPException(status_code=400, detail="input must contain non-empty strings")
        try:
            vectors = await batcher.embed(texts)
        except EmbeddingQueueFull as error:
            raise HTTPException(status_code=503, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        if len(vectors) != len(texts):
            raise HTTPException(status_code=400, detail="embedding count mismatch")
        return {
            "object": "list",
            "model": payload.get("model") or config.model,
            "data": [
                {"object": "embedding", "embedding": embedding_value(vector, encoding), "index": index}
                for index, vector in enumerate(vectors)
            ],
        }

    @app.get("/models")
    @app.get("/v1/models")
    def models() -> dict[str, Any]:
        # OpenAI-compatible model listing. Cloud embedding providers expose
        # GET /v1/models; the local service mirrors it so callers that probe
        # model availability before embedding behave identically on both paths.
        return {
            "object": "list",
            "data": [
                {
                    "id": config.model,
                    "object": "model",
                    "created": 0,
                    "owned_by": "bge-embed",
                }
            ],
        }

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "model": config.model,
            "device": device,
            "python": sys.executable,
            "torch": torch.__version__,
            "encode_batch_size": config.encode_batch_size,
            "max_padded_tokens": config.max_padded_tokens,
            "batcher": batcher.stats(),
        }

    return app


def main(argv: list[str] | None = None) -> None:
    import uvicorn

    config = parse_args(argv)
    uvicorn.run(create_app(config), host=config.host, port=config.port, log_level="warning")


if __name__ == "__main__":
    main()
