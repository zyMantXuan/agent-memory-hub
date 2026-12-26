#!/usr/bin/env python3
"""
Lightweight local Embedding HTTP server backed by fastembed (ONNX Runtime).

Binds strictly to 127.0.0.1 (never public). Implements an OpenAI-compatible
POST /v1/embeddings endpoint and GET /health probe for agent-memory's
LocalEmbeddingProvider.

Example:
  python scripts/local-embed-server.py --model BAAI/bge-small-zh-v1.5 --port 11435
"""

import argparse
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Default to hf-mirror when HF_ENDPOINT is not explicitly set (helps in CN).
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")

MAX_BODY_BYTES = 2 * 1024 * 1024


def load_model(model_name: str, cache_dir: str | None = None):
    from fastembed import TextEmbedding

    kwargs = {"model_name": model_name}
    if cache_dir:
        kwargs["cache_dir"] = cache_dir
    started = time.time()
    print(f"[local-embed] Loading model {model_name} (HF_ENDPOINT={os.environ.get('HF_ENDPOINT')})...", flush=True)
    model = TextEmbedding(**kwargs)
    # Warm up once to determine exact dimensions
    sample = next(iter(model.embed(["warmup"])))
    dims = len(sample)
    elapsed = time.time() - started
    print(f"[local-embed] Ready: model={model_name} dimensions={dims} load={elapsed:.2f}s", flush=True)
    return model, dims


def make_handler(model, model_name: str, dimensions: int):
    class EmbedHandler(BaseHTTPRequestHandler):
        def _send_json(self, status: int, payload: dict):
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            # Keep logs concise; never log request text content.
            sys.stdout.write(f"[local-embed] {self.command} {self.path} {args[1] if len(args) > 1 else ''}\n")
            sys.stdout.flush()

        def do_GET(self):
            if self.path == "/health":
                self._send_json(200, {
                    "ok": True,
                    "provider": "fastembed",
                    "model": model_name,
                    "dimensions": dimensions,
                })
                return
            self._send_json(404, {"error": {"message": "Not found"}})

        def do_POST(self):
            if self.path not in ("/v1/embeddings", "/embeddings"):
                self._send_json(404, {"error": {"message": "Not found"}})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > MAX_BODY_BYTES:
                    self._send_json(400, {"error": {"message": "Invalid Content-Length"}})
                    return
                raw = self.rfile.read(length)
                payload = json.loads(raw.decode("utf-8"))
                raw_input = payload.get("input")
                if isinstance(raw_input, str):
                    texts = [raw_input]
                elif isinstance(raw_input, list) and all(isinstance(x, str) for x in raw_input):
                    texts = raw_input
                else:
                    self._send_json(400, {"error": {"message": "input must be a string or list of strings"}})
                    return
                if not texts:
                    self._send_json(200, {"object": "list", "model": model_name, "data": []})
                    return

                vectors = list(model.embed(texts))
                data = [
                    {
                        "object": "embedding",
                        "index": idx,
                        "embedding": [float(v) for v in vec],
                    }
                    for idx, vec in enumerate(vectors)
                ]
                self._send_json(200, {
                    "object": "list",
                    "model": model_name,
                    "dimensions": dimensions,
                    "data": data,
                })
            except Exception as exc:
                self._send_json(500, {"error": {"message": str(exc)}})

    return EmbedHandler


def main():
    parser = argparse.ArgumentParser(description="Local fastembed HTTP server (127.0.0.1 only)")
    parser.add_argument("--model", default=os.environ.get("FASTEMBED_MODEL", "BAAI/bge-small-zh-v1.5"))
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("FASTEMBED_PORT", "11435")))
    parser.add_argument("--cache-dir", default=os.environ.get("FASTEMBED_CACHE_DIR") or None)
    args = parser.parse_args()

    if args.host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("Refusing to bind local-embed-server to a non-loopback address.")

    model, dimensions = load_model(args.model, args.cache_dir)
    handler = make_handler(model, args.model, dimensions)
    server = ThreadingHTTPServer((args.host, args.port), handler)
    print(f"[local-embed] Listening on http://{args.host}:{args.port}/v1/embeddings", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[local-embed] Shutting down.", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
