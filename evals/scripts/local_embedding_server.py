#!/usr/bin/env python3
"""Local OpenAI-compatible /v1/embeddings server for intfloat/multilingual-e5-base (ONNX int8).

Why this exists: the repo's local `.env.local` gateway (SenseNova Token Plan) exposes
chat completions only (`/embeddings` -> HTTP 404) and sets EMBEDDING_MODEL=local
(hashed bag-of-tokens vectors). To produce REAL semantic embeddings without an
OpenAI billing key, this server downloads the public pre-trained
`onnx-community/multilingual-e5-base-ONNX` weights (XLM-RoBERTa, 768 dims) once and
serves mean-pooled, L2-normalized embeddings over localhost HTTP.

Run:
  uv run --python 3.12 --with onnxruntime --with "tokenizers==0.21.4" \
    python evals/scripts/local_embedding_server.py --port 8765

No API key is required or read. Callers pass E5 prefixes ("query: " / "passage: ").
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = "onnx-community/multilingual-e5-base-ONNX"
FILES = {
    "model": f"https://huggingface.co/{REPO}/resolve/main/onnx/model_quantized.onnx",
    "tokenizer": f"https://huggingface.co/{REPO}/resolve/main/tokenizer.json",
}
MODEL_NAME = "intfloat/multilingual-e5-base"


def download(url: str, dest: Path) -> None:
    if dest.exists() and dest.stat().st_size > 1_000_000:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    print(f"[e5-server] downloading {url} -> {dest}", flush=True)
    req = urllib.request.Request(url, headers={"User-Agent": "kai-evals/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
        while True:
            chunk = resp.read(4 * 1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
    tmp.replace(dest)
    print(f"[e5-server] downloaded {dest.stat().st_size} bytes", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=int(os.environ.get("E5_PORT", "8765")))
    args = parser.parse_args()

    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    cache_dir = Path(os.environ.get("E5_CACHE_DIR", str(Path.home() / ".cache" / "kai-evals" / "e5-base")))
    model_path = cache_dir / "model_quantized.onnx"
    tok_path = cache_dir / "tokenizer.json"
    download(FILES["model"], model_path)
    download(FILES["tokenizer"], tok_path)

    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess = ort.InferenceSession(str(model_path), sess_options=opts, providers=["CPUExecutionProvider"])
    tok = Tokenizer.from_file(str(tok_path))
    tok.enable_truncation(max_length=512)
    input_names = {i.name for i in sess.get_inputs()}
    print(f"[e5-server] model loaded, inputs={sorted(input_names)}", flush=True)

    def encode(texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for start in range(0, len(texts), 16):
            batch = texts[start : start + 16]
            encs = [tok.encode(t) for t in batch]
            max_len = max(len(e.ids) for e in encs)
            pad_id = 1
            ids = [[*e.ids, *([pad_id] * (max_len - len(e.ids)))] for e in encs]
            mask = [[*e.attention_mask, *([0] * (max_len - len(e.attention_mask)))] for e in encs]
            feeds = {
                "input_ids": np.array(ids, dtype=np.int64),
                "attention_mask": np.array(mask, dtype=np.int64),
            }
            if "token_type_ids" in input_names:
                feeds["token_type_ids"] = np.zeros_like(feeds["input_ids"])
            out = sess.run(None, feeds)[0]  # [B, L, H]
            m = np.array(mask, dtype=np.float32)[:, :, None]
            summed = (out * m).sum(axis=1)
            counts = np.maximum(m.sum(axis=1), 1e-9)
            pooled = summed / counts
            norms = np.linalg.norm(pooled, axis=1, keepdims=True)
            pooled = pooled / np.maximum(norms, 1e-12)
            for row in pooled:
                vals = [float(x) for x in row]
                if not all(math.isfinite(v) for v in vals):
                    raise RuntimeError("non-finite embedding")
                vectors.append(vals)
        return vectors

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: object) -> None:
            pass

        def _send(self, code: int, body: dict) -> None:
            payload = json.dumps(body).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self) -> None:  # noqa: N802
            if self.path in ("/health", "/v1/models"):
                self._send(200, {"status": "ok", "model": MODEL_NAME})
            else:
                self._send(404, {"error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            if self.path not in ("/embeddings", "/v1/embeddings"):
                self._send(404, {"error": "not found"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                raw_input = body.get("input")
                texts = [raw_input] if isinstance(raw_input, str) else list(raw_input)
                t0 = time.time()
                vecs = encode(texts)
                self._send(
                    200,
                    {
                        "object": "list",
                        "model": body.get("model") or MODEL_NAME,
                        "data": [
                            {"object": "embedding", "index": i, "embedding": v}
                            for i, v in enumerate(vecs)
                        ],
                        "usage": {"prompt_tokens": 0, "total_tokens": 0, "elapsed_ms": round((time.time() - t0) * 1000, 2)},
                    },
                )
            except Exception as exc:  # noqa: BLE001
                self._send(500, {"error": {"message": str(exc), "type": "server_error"}})

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"[e5-server] listening on http://127.0.0.1:{args.port}/v1 model={MODEL_NAME}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
