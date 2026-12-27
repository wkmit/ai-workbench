"""Populate the offline FastEmbed cache used by packaged desktop builds.

The model file is large, so it is not committed to Git. Release runners run
this script after installing requirements-build.txt and before PyInstaller.
"""
from __future__ import annotations

import hashlib
from pathlib import Path

MODEL = "BAAI/bge-small-zh-v1.5"
EXPECTED_SHA256 = "1294ea4b6331115a353d81f96b85e8c8d7fdcc284453d5b2fab5b016230aad38"


def main() -> int:
    here = Path(__file__).resolve().parent
    cache = here / "models"
    cache.mkdir(parents=True, exist_ok=True)
    from fastembed import TextEmbedding

    # Constructing TextEmbedding resolves the model snapshot into the same
    # cache layout that sidecar.py ships and copies to the user's app data.
    TextEmbedding(model_name=MODEL, cache_dir=str(cache))
    candidates = list(cache.glob("models--Qdrant--bge-small-zh-v1.5/snapshots/*/model_optimized.onnx"))
    if not candidates:
        raise SystemExit(f"FastEmbed did not populate {cache}")
    digest = hashlib.sha256(candidates[0].read_bytes()).hexdigest()
    if digest != EXPECTED_SHA256:
        raise SystemExit(f"Unexpected ONNX checksum: {digest}")
    print(f"Offline embedding model ready: {candidates[0]} ({candidates[0].stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
