"""Tests for memory_backend.py.

Run with the semantic venv:

    .venv\\Scripts\\python.exe -B test_memory_backend.py

Config, persistence, vector and OpenAI-compatible mock-server tests use only
the stdlib.  FastEmbed/local-Chroma and real-Chroma-CLI tests skip when their
optional dependency/executable is unavailable.
"""

from __future__ import annotations

import ast
import copy
import http.server
import importlib.util
import json
import math
import os
import pathlib
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.parse
import urllib.request
from pathlib import Path
from unittest import mock

import memory_backend as mb
from memory_backend import (
    SETTINGS_KEY,
    ConfigError,
    DimensionMismatchError,
    MemoryBackend,
    MemoryBackendError,
    collection_names,
    config_fingerprint,
    get_persisted_config,
    normalize_config,
    normalize_vector,
    redact_config,
    resolve_top_k,
    save_persisted_config,
)

HAS_CHROMADB = importlib.util.find_spec("chromadb") is not None
HAS_FASTEMBED = importlib.util.find_spec("fastembed") is not None
MODEL_DIR = Path(__file__).with_name("models")
CHROMA_EXE = Path(sys.executable).with_name("chroma.exe" if os.name == "nt" else "chroma")


# ---------------------------------------------------------------------------
# Helpers / local services
# ---------------------------------------------------------------------------


def _raw_vector(text: str, dimension: int) -> list[float]:
    """Deterministic, non-zero, non-unit vector used by the fake embedding API."""
    if dimension <= 0:
        return []
    seed = sum(ord(ch) for ch in str(text)) % 997
    values = [1.0 + seed / 1000.0]
    for index in range(1, dimension):
        values.append(1.0 / (index + 1) + ((seed >> (index % 8)) & 7) / 100.0)
    return values[:dimension]


class _MockHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def do_POST(self) -> None:  # noqa: N802 - stdlib name
        owner = self.server.owner  # type: ignore[attr-defined]
        try:
            length = int(self.headers.get("Content-Length", "0") or 0)
            raw = self.rfile.read(length)
        except Exception:
            raw = b""
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception:
            payload = None
        split = urllib.parse.urlsplit(self.path)
        record = {
            "path": split.path,
            "query": split.query,
            "authorization": self.headers.get("Authorization"),
            "headers": {key.lower(): value for key, value in self.headers.items()},
            "payload": payload,
            "raw": raw,
        }
        owner.requests.append(record)
        try:
            status, body = owner.responder(record)
        except Exception as exc:  # pragma: no cover - defensive test plumbing
            status, body = 500, {"error": {"message": f"mock responder failed: {exc}"}}
        if isinstance(body, bytes):
            data = body
        elif isinstance(body, str):
            data = body.encode("utf-8")
        else:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass


class _MockHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class MockEmbeddingServer:
    """Tiny OpenAI-compatible embedding endpoint that records every request."""

    def __init__(self, dimensions: int = 4):
        self.requests: list[dict] = []
        self.dimensions = dimensions
        self.responder = self.echo
        self._httpd = _MockHTTPServer(("127.0.0.1", 0), _MockHandler)
        self._httpd.owner = self  # type: ignore[attr-defined]
        self.thread = threading.Thread(
            target=self._httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.thread.start()
        self.port = self._httpd.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        self._closed = False

    def echo(self, record: dict) -> tuple[int, dict]:
        payload = record.get("payload") or {}
        inputs = payload.get("input") or []
        data = [
            {"object": "embedding", "index": index, "embedding": _raw_vector(text, self.dimensions)}
            for index, text in enumerate(inputs)
        ]
        # Deliberately out of order: the backend must sort by data[].index.
        data.reverse()
        return 200, {
            "object": "list",
            "data": data,
            "model": payload.get("model"),
            "usage": {"prompt_tokens": 1, "total_tokens": 1},
        }

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._httpd.shutdown()
        finally:
            self._httpd.server_close()
            self.thread.join(timeout=5)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class ChromaCliServer:
    """A real `chroma run` process used for the HttpClient integration test."""

    def __init__(self, root: Path, executable: Path = CHROMA_EXE):
        self.root = Path(root)
        self.data_dir = self.root / "chroma-http-data"
        self.log_path = self.root / "chroma-http.log"
        self.port = _free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        self._closed = False
        self.log_handle = open(self.log_path, "wb")
        self.proc = subprocess.Popen(
            [
                str(executable),
                "run",
                "--path",
                str(self.data_dir),
                "--host",
                "127.0.0.1",
                "--port",
                str(self.port),
            ],
            cwd=str(self.root),
            stdin=subprocess.DEVNULL,
            stdout=self.log_handle,
            stderr=subprocess.STDOUT,
        )
        try:
            self._wait_ready()
        except Exception:
            self.close()
            raise

    def _log_tail(self) -> str:
        try:
            self.log_handle.flush()
            return self.log_path.read_bytes().decode("utf-8", "replace")[-2500:]
        except Exception as exc:  # pragma: no cover - diagnostic only
            return f"<could not read Chroma log: {exc}>"

    def _wait_ready(self, timeout: float = 45.0) -> None:
        deadline = time.monotonic() + timeout
        last_error: Exception | None = None
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(
                    f"Chroma server exited with code {self.proc.returncode}: {self._log_tail()}"
                )
            try:
                with urllib.request.urlopen(self.url + "/api/v2/heartbeat", timeout=1.0) as response:
                    if response.status == 200:
                        return
            except Exception as exc:
                last_error = exc
            time.sleep(0.2)
        raise RuntimeError(
            f"Chroma server did not become ready: {last_error}; log: {self._log_tail()}"
        )

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        proc = self.proc
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    pass
        try:
            self.log_handle.close()
        except Exception:
            pass


class _TempDirTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="wb-memory-backend-"))
        self.addCleanup(self._cleanup_root)

    def _cleanup_root(self) -> None:
        for _ in range(5):
            if not self.root.exists():
                return
            shutil.rmtree(self.root, ignore_errors=True)
            if self.root.exists():
                time.sleep(0.2)


# ---------------------------------------------------------------------------
# Configuration / pure functions
# ---------------------------------------------------------------------------


class ConfigTests(unittest.TestCase):
    def test_defaults_reproduce_legacy_behavior(self) -> None:
        cfg = normalize_config()
        self.assertEqual(
            cfg,
            {
                "embedding": {
                    "provider": "fastembed",
                    "model": "BAAI/bge-small-zh-v1.5",
                    "dimensions": "auto",
                    "normalize": True,
                    "endpoint": "",
                    "apiKeyEnv": "OPENAI_API_KEY",
                    "apiKey": "",
                    "headers": {},
                    "batchSize": 64,
                    "threads": 0,
                    "timeoutMs": 30000,
                    "maxInputChars": 8000,
                },
                "vectorStore": {
                    "provider": "chroma-local",
                    "url": "",
                    "tenant": "default_tenant",
                    "database": "default_database",
                    "apiKeyEnv": "CHROMA_API_KEY",
                    "apiKey": "",
                    "headers": {},
                    "collectionPrefix": "workbench",
                },
                "index": {
                    "metric": "cosine",
                    "hnsw": {"m": 16, "efConstruction": 100, "efSearch": 100},
                },
                "retrieval": {
                    "knowledge": {"topK": 4, "candidateK": 20, "minScore": 0.0},
                    "memory": {"project": 5, "version": 5, "session": 2},
                },
                "fallback": {"policy": "hash", "strict": False},
            },
        )
        self.assertEqual(collection_names(cfg), ("workbench_knowledge", "workbench_memory"))

    def test_deep_merge_is_independent_and_rejects_unknown_keys(self) -> None:
        raw = {
            "embedding": {"batchSize": 3},
            "index": {"hnsw": {"m": 8}},
            "retrieval": {"memory": {"session": 0}},
        }
        snapshot = copy.deepcopy(raw)
        cfg = normalize_config(raw)
        self.assertEqual(raw, snapshot)
        self.assertEqual(cfg["embedding"]["batchSize"], 3)
        self.assertEqual(cfg["embedding"]["model"], "BAAI/bge-small-zh-v1.5")
        self.assertEqual(cfg["index"]["hnsw"], {"m": 8, "efConstruction": 100, "efSearch": 100})
        self.assertEqual(
            cfg["retrieval"]["memory"], {"project": 5, "version": 5, "session": 0}
        )
        self.assertEqual(cfg["retrieval"]["knowledge"]["topK"], 4)
        # Returned structures must not alias defaults or the input.
        cfg["embedding"]["model"] = "mutated"
        cfg["index"]["hnsw"]["m"] = 99
        raw["embedding"]["batchSize"] = 999
        self.assertEqual(normalize_config()["embedding"]["model"], "BAAI/bge-small-zh-v1.5")
        self.assertEqual(normalize_config()["index"]["hnsw"]["m"], 16)
        self.assertEqual(cfg["embedding"]["batchSize"], 3)
        self.assertEqual(normalize_config(raw)["embedding"]["batchSize"], 999)
        # Idempotent: an already-normalized config is accepted unchanged.
        self.assertEqual(normalize_config(normalize_config({"embedding": {"normalize": False}}))[
            "embedding"
        ]["normalize"], False)
        with self.assertRaises(ConfigError):
            normalize_config({"embedding": {"typo": 1}})
        with self.assertRaises(ConfigError):
            normalize_config({"unknown": {}})
        with self.assertRaises(ConfigError):
            normalize_config({"embedding": "fastembed"})
        with self.assertRaises(ConfigError):
            normalize_config({"index": {"hnsw": "large"}})
        with self.assertRaises(ConfigError):
            normalize_config([])  # type: ignore[arg-type]

    def test_deep_validation_rejects_bad_values(self) -> None:
        invalid: list[tuple[str, dict]] = [
            ("embedding provider", {"embedding": {"provider": "openai"}}),
            ("embedding model empty", {"embedding": {"model": "  "}}),
            ("embedding model type", {"embedding": {"model": 123}}),
            ("dimensions zero", {"embedding": {"dimensions": 0}}),
            ("dimensions bool", {"embedding": {"dimensions": True}}),
            ("dimensions numeric string", {"embedding": {"dimensions": "512"}}),
            ("dimensions float", {"embedding": {"dimensions": 12.5}}),
            ("dimensions other string", {"embedding": {"dimensions": "big"}}),
            ("dimensions null", {"embedding": {"dimensions": None}}),
            ("normalize string", {"embedding": {"normalize": "yes"}}),
            ("openai endpoint required", {"embedding": {"provider": "openai-compatible"}}),
            ("endpoint scheme", {"embedding": {"endpoint": "ftp://example.test/v1"}}),
            ("endpoint credentials", {"embedding": {"endpoint": "https://u:p@example.test/v1"}}),
            ("apiKeyEnv bad", {"embedding": {"apiKeyEnv": "NOT-A-NAME"}}),
            ("batch zero", {"embedding": {"batchSize": 0}}),
            ("batch float", {"embedding": {"batchSize": 2.5}}),
            ("timeout too low", {"embedding": {"timeoutMs": 10}}),
            ("timeout too high", {"embedding": {"timeoutMs": 600001}}),
            ("maxInputChars zero", {"embedding": {"maxInputChars": 0}}),
            ("vector provider", {"vectorStore": {"provider": "chroma"}}),
            ("http url required", {"vectorStore": {"provider": "chroma-http"}}),
            (
                "http url path",
                {"vectorStore": {"provider": "chroma-http", "url": "http://127.0.0.1:8000/v1"}},
            ),
            (
                "http url query",
                {"vectorStore": {"provider": "chroma-http", "url": "http://127.0.0.1:8000/?x=1"}},
            ),
            ("url credentials", {"vectorStore": {"url": "http://u:p@localhost:8000"}}),
            ("url bad port", {"vectorStore": {"url": "http://localhost:99999"}}),
            ("headers type", {"vectorStore": {"headers": []}}),
            ("header name", {"vectorStore": {"headers": {"Bad Header": "x"}}}),
            ("header value type", {"vectorStore": {"headers": {"X-Test": 1}}}),
            ("header CRLF", {"vectorStore": {"headers": {"X-Test": "a\r\nb"}}}),
            ("prefix space", {"vectorStore": {"collectionPrefix": "bad prefix"}}),
            ("prefix empty", {"vectorStore": {"collectionPrefix": ""}}),
            ("prefix too long", {"vectorStore": {"collectionPrefix": "a" * 81}}),
            ("metric", {"index": {"metric": "dot"}}),
            ("hnsw m low", {"index": {"hnsw": {"m": 1}}}),
            ("hnsw m bool", {"index": {"hnsw": {"m": True}}}),
            ("hnsw efConstruction", {"index": {"hnsw": {"efConstruction": 0}}}),
            ("hnsw efSearch", {"index": {"hnsw": {"efSearch": 10001}}}),
            ("topK negative", {"retrieval": {"knowledge": {"topK": -1}}}),
            ("candidateK float", {"retrieval": {"knowledge": {"candidateK": 1.5}}}),
            ("minScore nan", {"retrieval": {"knowledge": {"minScore": float("nan")}}}),
            ("minScore range", {"retrieval": {"knowledge": {"minScore": 1.1}}}),
            ("memory cap negative", {"retrieval": {"memory": {"session": -1}}}),
            ("memory layer unknown", {"retrieval": {"memory": {"global": 1}}}),
            ("fallback policy", {"fallback": {"policy": "none"}}),
            ("fallback strict type", {"fallback": {"strict": 1}}),
            ("embedding section null", {"embedding": None}),
        ]
        for label, raw in invalid:
            with self.subTest(label=label):
                with self.assertRaises(ConfigError):
                    normalize_config(raw)
        self.assertTrue(issubclass(ConfigError, ValueError))

    def test_full_custom_config_normalizes(self) -> None:
        raw = {
            "embedding": {
                "provider": " OpenAI-Compatible ",
                "model": "  embed-model  ",
                "dimensions": 8,
                "normalize": False,
                "endpoint": "HTTPS://Embed.Example.test:8443/v1/",
                "apiKeyEnv": "",
                "apiKey": "  sk-embed-secret  ",
                "batchSize": 3,
                "timeoutMs": 5000,
                "maxInputChars": 128,
            },
            "vectorStore": {
                "provider": "chroma-http",
                "url": "HTTPS://Chroma.Example.test:8443/",
                "tenant": " tenant_1 ",
                "database": "database_1",
                "apiKeyEnv": "MY_CHROMA_KEY",
                "apiKey": "chroma-secret",
                "headers": {"X-Workbench-Test": "yes"},
                "collectionPrefix": "custom_1",
            },
            "index": {"metric": "IP", "hnsw": {"m": 8, "efConstruction": 64, "efSearch": 32}},
            "retrieval": {
                "knowledge": {"topK": 7, "candidateK": 30, "minScore": 0.25},
                "memory": {"project": 9, "version": 4, "session": 0},
            },
            "fallback": {"policy": "off", "strict": True},
        }
        cfg = normalize_config(raw)
        self.assertEqual(cfg["embedding"]["provider"], "openai-compatible")
        self.assertEqual(cfg["embedding"]["model"], "embed-model")
        self.assertEqual(cfg["embedding"]["dimensions"], 8)
        self.assertEqual(cfg["embedding"]["endpoint"], "https://embed.example.test:8443/v1/")
        self.assertEqual(cfg["embedding"]["apiKeyEnv"], "")
        self.assertEqual(cfg["embedding"]["apiKey"], "sk-embed-secret")
        self.assertEqual(cfg["vectorStore"]["url"], "https://chroma.example.test:8443/")
        self.assertEqual(cfg["vectorStore"]["tenant"], "tenant_1")
        self.assertEqual(cfg["vectorStore"]["headers"], {"X-Workbench-Test": "yes"})
        self.assertEqual(cfg["vectorStore"]["collectionPrefix"], "custom_1")
        self.assertEqual(cfg["index"]["metric"], "ip")
        self.assertEqual(cfg["index"]["hnsw"], {"m": 8, "efConstruction": 64, "efSearch": 32})
        self.assertEqual(cfg["retrieval"]["knowledge"], {"topK": 7, "candidateK": 30, "minScore": 0.25})
        self.assertEqual(cfg["retrieval"]["memory"], {"project": 9, "version": 4, "session": 0})
        self.assertEqual(cfg["fallback"], {"policy": "off", "strict": True})
        # Clearing an API key env var is valid; an empty runtime key remains empty.
        self.assertEqual(normalize_config({"embedding": {"apiKeyEnv": ""}})["embedding"]["apiKeyEnv"], "")

    def test_top_level_imports_are_stdlib_only(self) -> None:
        source = Path(mb.__file__).read_text(encoding="utf-8")
        tree = ast.parse(source)
        roots: set[str] = set()
        for node in tree.body:
            if isinstance(node, ast.Import):
                roots.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                roots.add(node.module.split(".")[0])
        self.assertIn("hashlib", roots)
        self.assertIn("sqlite3", roots)
        non_stdlib = sorted(root for root in roots if root not in sys.stdlib_module_names)
        self.assertEqual(non_stdlib, [], f"non-stdlib top-level imports: {non_stdlib}")


class FingerprintNamingTests(unittest.TestCase):
    def test_fingerprint_is_sha256_and_changes_with_effective_settings(self) -> None:
        base = normalize_config()
        first = config_fingerprint(base)
        self.assertRegex(first, r"^[0-9a-f]{64}$")
        self.assertEqual(first, config_fingerprint(copy.deepcopy(base)))
        self.assertEqual(first, mb.DEFAULT_FINGERPRINT)

        def changed(patch: dict) -> str:
            return config_fingerprint(patch)

        model = changed({"embedding": {"model": "BAAI/bge-base-zh-v1.5"}})
        normalize = changed({"embedding": {"normalize": False}})
        metric = changed({"index": {"metric": "l2"}})
        m_value = changed({"index": {"hnsw": {"m": 8}}})
        ef_construction = changed({"index": {"hnsw": {"efConstruction": 64}}})
        ef_search = changed({"index": {"hnsw": {"efSearch": 32}}})
        fastembed_numeric_dim = changed({"embedding": {"dimensions": 512}})
        for label, fingerprint in [
            ("model", model),
            ("normalize", normalize),
            ("metric", metric),
            ("hnsw.m", m_value),
            ("hnsw.efConstruction", ef_construction),
            ("hnsw.efSearch", ef_search),
            ("numeric dimension", fastembed_numeric_dim),
        ]:
            with self.subTest(label=label):
                self.assertNotEqual(first, fingerprint)

        openai_base = {
            "embedding": {
                "provider": "openai-compatible",
                "endpoint": "https://embed.example.test/v1",
                "model": "embed-a",
                "dimensions": "auto",
            }
        }
        openai_fp = config_fingerprint(openai_base)
        self.assertNotEqual(first, openai_fp)
        self.assertNotEqual(openai_fp, changed({"embedding": {**openai_base["embedding"], "dimensions": 8}}))
        self.assertNotEqual(
            openai_fp,
            changed({"embedding": {**openai_base["embedding"], "model": "embed-b"}}),
        )
        self.assertNotEqual(
            openai_fp,
            changed(
                {
                    "embedding": {
                        **openai_base["embedding"],
                        "endpoint": "https://other.example.test/v1",
                    }
                }
            ),
        )
        # A base URL and its full /embeddings form describe the same endpoint.
        self.assertEqual(
            openai_fp,
            config_fingerprint(
                {"embedding": {**openai_base["embedding"], "endpoint": "https://embed.example.test/v1/embeddings"}}
            ),
        )
        self.assertEqual(
            openai_fp,
            config_fingerprint(
                {"embedding": {**openai_base["embedding"], "endpoint": "https://embed.example.test/v1/"}}
            ),
        )

    def test_fingerprint_ignores_non_effective_settings_and_secrets(self) -> None:
        base = normalize_config(
            {
                "embedding": {
                    "provider": "openai-compatible",
                    "endpoint": "https://embed.example.test/v1",
                    "model": "embed-a",
                },
                "vectorStore": {
                    "provider": "chroma-http",
                    "url": "http://chroma.example.test:8000",
                },
            }
        )
        base_fp = config_fingerprint(base)
        non_effective = copy.deepcopy(base)
        non_effective["embedding"].update(
            apiKey="runtime-secret-one",
            apiKeyEnv="SOME_OTHER_ENV",
            batchSize=1,
            timeoutMs=999,
            maxInputChars=17,
        )
        non_effective["vectorStore"].update(
            apiKey="chroma-secret-one",
            apiKeyEnv="ANOTHER_ENV",
            headers={"X-Testing": "one"},
            tenant="tenant-x",
            database="database-x",
            url="https://other-chroma.example.test:9443",
        )
        non_effective["retrieval"]["knowledge"]["topK"] = 99
        non_effective["retrieval"]["memory"]["session"] = 0
        non_effective["fallback"] = {"policy": "off", "strict": True}
        non_effective["vectorStore"]["collectionPrefix"] = "other-prefix"
        self.assertEqual(base_fp, config_fingerprint(non_effective))
        # FastEmbed ignores a stray endpoint and all secrets as well.
        default_fp = config_fingerprint()
        self.assertEqual(
            default_fp,
            config_fingerprint(
                {
                    "embedding": {
                        "apiKey": "secret",
                        "endpoint": "https://ignored.example.test/v1",
                        "batchSize": 2,
                    },
                    "vectorStore": {
                        "apiKey": "another-secret",
                        "headers": {"Authorization": "Bearer inline"},
                    },
                }
            ),
        )

    def test_collection_names_legacy_and_versioned(self) -> None:
        self.assertEqual(collection_names(), ("workbench_knowledge", "workbench_memory"))
        self.assertEqual(collection_names(normalize_config()), ("workbench_knowledge", "workbench_memory"))
        # Non-effective settings keep legacy names (and therefore existing data).
        self.assertEqual(
            collection_names(
                {
                    "embedding": {"apiKey": "secret", "batchSize": 3},
                    "retrieval": {"knowledge": {"topK": 8}},
                    "vectorStore": {"headers": {"X-Test": "1"}},
                }
            ),
            ("workbench_knowledge", "workbench_memory"),
        )
        self.assertEqual(collection_names({"vectorStore": {"collectionPrefix": "alt"}}), (
            "alt_knowledge",
            "alt_memory",
        ))
        variant = normalize_config(
            {
                "embedding": {"normalize": False},
                "index": {"metric": "l2", "hnsw": {"m": 8}},
                "vectorStore": {"collectionPrefix": "alt"},
            }
        )
        names = collection_names(variant)
        self.assertEqual(len(names), 2)
        self.assertNotIn(names[0], ("workbench_knowledge", "alt_knowledge"))
        self.assertRegex(names[0], r"^alt_knowledge_v2_[0-9a-f]{12}$")
        self.assertRegex(names[1], r"^alt_memory_v2_[0-9a-f]{12}$")
        self.assertEqual(names[0].rsplit("_", 1)[1], names[1].rsplit("_", 1)[1])
        self.assertEqual(names[0].rsplit("_", 1)[1], config_fingerprint(variant)[:12])
        for patch in (
            {"embedding": {"model": "other-model"}},
            {"embedding": {"normalize": False}},
            {"index": {"metric": "ip"}},
            {"index": {"hnsw": {"m": 8}}},
            {"index": {"hnsw": {"efConstruction": 64}}},
            {"index": {"hnsw": {"efSearch": 32}}},
        ):
            with self.subTest(patch=patch):
                self.assertNotEqual(collection_names(patch), ("workbench_knowledge", "workbench_memory"))
        self.assertNotEqual(
            collection_names({"embedding": {"model": "a"}}),
            collection_names({"embedding": {"model": "b"}}),
        )
        self.assertEqual(
            collection_names({"embedding": {"model": "a"}}),
            collection_names({"embedding": {"model": "a", "apiKey": "different-secret"}}),
        )

    def test_resolve_top_k(self) -> None:
        cfg = normalize_config()
        self.assertEqual(resolve_top_k(cfg, "knowledge"), 4)
        self.assertEqual(resolve_top_k(cfg, " Knowledge "), 4)
        self.assertEqual(resolve_top_k(cfg, "memory", "project"), 5)
        self.assertEqual(resolve_top_k(cfg, "memory", "version"), 5)
        self.assertEqual(resolve_top_k(cfg, "memory", "session"), 2)
        # With no layer, the total memory budget is returned.
        self.assertEqual(resolve_top_k(cfg, "memory"), 12)
        custom = {
            "retrieval": {
                "knowledge": {"topK": 9},
                "memory": {"project": 1, "version": 2, "session": 0},
            }
        }
        self.assertEqual(resolve_top_k(custom, "knowledge"), 9)
        self.assertEqual(resolve_top_k(custom, "memory", "project"), 1)
        self.assertEqual(resolve_top_k(custom, "memory", "version"), 2)
        self.assertEqual(resolve_top_k(custom, "memory", "session"), 0)
        self.assertEqual(resolve_top_k(custom, "memory"), 3)
        with self.assertRaises(ValueError):
            resolve_top_k(cfg, "unknown")
        with self.assertRaises(ValueError):
            resolve_top_k(cfg, "memory", "global")
        with self.assertRaises(ValueError):
            resolve_top_k(cfg, None)  # type: ignore[arg-type]

    def test_collection_configuration_is_typed_hnsw(self) -> None:
        default = MemoryBackend.collection_configuration(normalize_config())
        self.assertEqual(
            default,
            {
                "hnsw": {
                    "space": "cosine",
                    "ef_construction": 100,
                    "ef_search": 100,
                    "max_neighbors": 16,
                }
            },
        )
        custom = {
            "index": {
                "metric": "l2",
                "hnsw": {"m": 8, "efConstruction": 64, "efSearch": 32},
            }
        }
        typed = MemoryBackend.collection_configuration(custom)
        self.assertEqual(
            typed,
            {
                "hnsw": {
                    "space": "l2",
                    "ef_construction": 64,
                    "ef_search": 32,
                    "max_neighbors": 8,
                }
            },
        )
        # Fresh dict each call; callers cannot mutate shared state.
        typed["hnsw"]["space"] = "ip"
        self.assertEqual(MemoryBackend.collection_configuration(custom)["hnsw"]["space"], "l2")
        self.assertEqual(
            MemoryBackend.collection_configuration(normalize_config())["hnsw"]["space"], "cosine"
        )


class VectorTests(unittest.TestCase):
    def test_normalize_vector_l2(self) -> None:
        self.assertEqual(normalize_vector([3, 4]), [0.6, 0.8])
        result = normalize_vector((3.0, 4.0))
        self.assertIsInstance(result, list)
        self.assertAlmostEqual(math.hypot(*result), 1.0, places=12)
        result = normalize_vector([-2, 0, 0])
        self.assertEqual(result, [-1.0, 0.0, 0.0])
        self.assertEqual(normalize_vector([7.5]), [1.0])
        self.assertEqual(normalize_vector(x for x in [0, 5]), [0.0, 1.0])
        # Already-normalized vectors stay normalized; normalize does not round.
        again = normalize_vector([0.6, 0.8])
        self.assertAlmostEqual(again[0], 0.6, places=12)
        self.assertAlmostEqual(again[1], 0.8, places=12)

    def test_normalize_vector_rejects_invalid_values(self) -> None:
        for bad in ([0, 0], [], [float("nan"), 1], [float("inf"), 1], ["a", 1], [True, 1], [None, 1], "123", 5):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    normalize_vector(bad)  # type: ignore[arg-type]
        self.assertFalse(issubclass(ValueError, MemoryBackendError))
        self.assertTrue(issubclass(DimensionMismatchError, MemoryBackendError))
        self.assertTrue(issubclass(DimensionMismatchError, ValueError))

    def test_backend_normalization_and_validation_errors(self) -> None:
        server = MockEmbeddingServer(dimensions=4)
        self.addCleanup(server.close)
        backend = MemoryBackend(
            {
                "embedding": {
                    "provider": "openai-compatible",
                    "model": "vec-test",
                    "dimensions": 4,
                    "endpoint": server.url + "/v1",
                    "apiKeyEnv": "",
                    "normalize": True,
                    "batchSize": 4,
                    "timeoutMs": 2000,
                }
            }
        )
        self.addCleanup(backend.close)
        vectors = backend.embed_documents(["alpha", "beta"])
        for text, vector in zip(["alpha", "beta"], vectors):
            self.assertEqual(len(vector), 4)
            self.assertAlmostEqual(math.hypot(*vector), 1.0, places=10)
            for actual, expected in zip(vector, normalize_vector(_raw_vector(text, 4))):
                self.assertAlmostEqual(actual, expected, places=12)
        self.assertEqual(vectors[0], backend.embed_query("alpha"))

        # normalize=false leaves provider values untouched (finite/non-zero is still required).
        raw_backend = MemoryBackend(
            {
                "embedding": {
                    "provider": "openai-compatible",
                    "model": "vec-test",
                    "dimensions": 4,
                    "endpoint": server.url + "/v1",
                    "apiKeyEnv": "",
                    "normalize": False,
                    "batchSize": 4,
                    "timeoutMs": 2000,
                }
            }
        )
        self.addCleanup(raw_backend.close)
        raw = raw_backend.embed_documents(["alpha"])
        self.assertEqual(raw[0], _raw_vector("alpha", 4))
        self.assertAlmostEqual(math.hypot(*raw[0]), math.hypot(*_raw_vector("alpha", 4)), places=12)
        self.assertNotAlmostEqual(math.hypot(*raw[0]), 1.0, places=3)

        # A zero vector is rejected in both modes, with a MemoryBackendError.
        def zero_responder(record: dict) -> tuple[int, dict]:
            return 200, {"data": [{"index": 0, "embedding": [0.0, 0.0, 0.0, 0.0]}]}

        server.responder = zero_responder
        for candidate in (backend, raw_backend):
            with self.assertRaises(MemoryBackendError) as context:
                candidate.embed_query("zero")
            self.assertIn("zero vector", str(context.exception).lower())

    def test_dimension_mismatch_is_explicit_and_never_truncates(self) -> None:
        server = MockEmbeddingServer(dimensions=3)
        self.addCleanup(server.close)
        backend = MemoryBackend(
            {
                "embedding": {
                    "provider": "openai-compatible",
                    "model": "dim-test",
                    "dimensions": 4,
                    "endpoint": server.url + "/v1",
                    "apiKeyEnv": "",
                    "batchSize": 2,
                    "timeoutMs": 2000,
                }
            }
        )
        self.addCleanup(backend.close)
        with self.assertRaises(DimensionMismatchError) as context:
            backend.embed_documents(["alpha", "beta"])
        message = str(context.exception)
        self.assertIn("expected 4", message)
        self.assertIn("got 3", message)
        self.assertIn("never truncated or padded", message)
        # A syntactically valid response with the wrong dimension is not retried.
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(server.requests[0]["payload"]["dimensions"], 4)

    def test_auto_dimension_is_adopted_and_must_stay_consistent(self) -> None:
        server = MockEmbeddingServer(dimensions=4)
        self.addCleanup(server.close)
        backend = MemoryBackend(
            {
                "embedding": {
                    "provider": "openai-compatible",
                    "model": "auto-dim-test",
                    "dimensions": "auto",
                    "endpoint": server.url + "/v1",
                    "apiKeyEnv": "",
                    "batchSize": 2,
                    "timeoutMs": 2000,
                }
            }
        )
        self.addCleanup(backend.close)
        self.assertIsNone(backend.dimension)
        docs = backend.embed_documents(["alpha", "beta"])
        self.assertEqual(backend.dimension, 4)
        self.assertEqual(len(docs), 2)
        # A later provider response with another length is rejected explicitly.
        server.dimensions = 5
        with self.assertRaises(DimensionMismatchError) as context:
            backend.embed_query("gamma")
        self.assertIn("expected 4", str(context.exception))
        self.assertIn("got 5", str(context.exception))

        # Inconsistent dimensions inside one embed call are also rejected.
        other = MockEmbeddingServer(dimensions=4)
        self.addCleanup(other.close)

        def alternating(record: dict) -> tuple[int, dict]:
            dim = 4 if len(other.requests) == 1 else 5
            inputs = record["payload"]["input"]
            return 200, {
                "data": [{"index": i, "embedding": _raw_vector(t, dim)} for i, t in enumerate(inputs)]
            }

        other.responder = alternating
        other_backend = MemoryBackend(
            {
                "embedding": {
                    "provider": "openai-compatible",
                    "model": "auto-dim-test",
                    "dimensions": "auto",
                    "endpoint": other.url + "/v1",
                    "apiKeyEnv": "",
                    "batchSize": 1,
                    "timeoutMs": 2000,
                }
            }
        )
        self.addCleanup(other_backend.close)
        with self.assertRaises(DimensionMismatchError):
            other_backend.embed_documents(["alpha", "beta"])
        self.assertEqual(len(other.requests), 2)


# ---------------------------------------------------------------------------
# Persistence / redaction
# ---------------------------------------------------------------------------


class PersistenceTests(_TempDirTestCase):
    def _new_conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        return conn

    def test_redact_config_blanks_only_runtime_api_keys(self) -> None:
        raw = {
            "embedding": {
                "provider": "openai-compatible",
                "endpoint": "https://embed.example.test/v1",
                "apiKey": "embedding-SECRET-123",
                "apiKeyEnv": "MY_EMBED_KEY",
            },
            "vectorStore": {
                "provider": "chroma-http",
                "url": "https://chroma.example.test:8443",
                "apiKey": "chroma-SECRET-456",
                "apiKeyEnv": "MY_CHROMA_KEY",
                "headers": {"X-Test": "kept"},
            },
        }
        redacted = redact_config(raw)
        self.assertEqual(redacted["embedding"]["apiKey"], "")
        self.assertEqual(redacted["vectorStore"]["apiKey"], "")
        self.assertNotIn("embedding-SECRET-123", json.dumps(redacted))
        self.assertNotIn("chroma-SECRET-456", json.dumps(redacted))
        self.assertEqual(redacted["embedding"]["apiKeyEnv"], "MY_EMBED_KEY")
        self.assertEqual(redacted["vectorStore"]["apiKeyEnv"], "MY_CHROMA_KEY")
        self.assertEqual(redacted["vectorStore"]["headers"], {"X-Test": "kept"})
        self.assertEqual(redacted["embedding"]["provider"], "openai-compatible")
        # Input is not modified and redaction output is not aliased to the input.
        self.assertEqual(raw["embedding"]["apiKey"], "embedding-SECRET-123")
        self.assertEqual(raw["vectorStore"]["apiKey"], "chroma-SECRET-456")
        redacted["embedding"]["model"] = "changed"
        self.assertEqual(raw["embedding"].get("model"), None)
        self.assertEqual(redact_config(None)["embedding"]["apiKey"], "")

    def test_save_get_roundtrip_without_plaintext_keys_plain_and_row(self) -> None:
        conn = self._new_conn()
        self.assertEqual(get_persisted_config(conn), normalize_config())
        raw = {
            "embedding": {
                "provider": "openai-compatible",
                "endpoint": "https://embed.example.test/v1",
                "model": "custom-embed",
                "dimensions": 12,
                "apiKey": "embedding-PLAINTEXT-SECRET",
                "apiKeyEnv": "MY_EMBED_KEY",
            },
            "vectorStore": {
                "provider": "chroma-http",
                "url": "http://127.0.0.1:8123",
                "apiKey": "chroma-PLAINTEXT-SECRET",
                "apiKeyEnv": "MY_CHROMA_KEY",
                "collectionPrefix": "mywork",
            },
            "index": {"metric": "l2", "hnsw": {"m": 24, "efConstruction": 150}},
        }
        saved = save_persisted_config(conn, raw)
        self.assertEqual(saved["embedding"]["apiKey"], "")
        self.assertEqual(saved["vectorStore"]["apiKey"], "")
        self.assertEqual(saved["embedding"]["model"], "custom-embed")
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (SETTINGS_KEY,)).fetchone()
        self.assertIsNotNone(row)
        stored_text = row[0]
        self.assertNotIn("embedding-PLAINTEXT-SECRET", stored_text)
        self.assertNotIn("chroma-PLAINTEXT-SECRET", stored_text)
        stored = json.loads(stored_text)
        self.assertEqual(stored["embedding"]["apiKey"], "")
        self.assertEqual(stored["vectorStore"]["apiKey"], "")
        self.assertEqual(stored["embedding"]["dimensions"], 12)
        self.assertEqual(stored["index"]["hnsw"]["m"], 24)
        self.assertEqual(stored["index"]["hnsw"]["efConstruction"], 150)
        self.assertEqual(stored["index"]["hnsw"]["efSearch"], 100)
        self.assertEqual(stored["retrieval"]["knowledge"]["topK"], 4)

        got_plain = get_persisted_config(conn)
        self.assertEqual(got_plain, saved)
        self.assertEqual(got_plain["embedding"]["apiKey"], "")
        self.assertEqual(got_plain["vectorStore"]["apiKey"], "")
        self.assertEqual(got_plain["embedding"]["apiKeyEnv"], "MY_EMBED_KEY")

        conn.row_factory = sqlite3.Row
        got_row = get_persisted_config(conn)
        self.assertEqual(got_row, saved)
        # A Store-like wrapper exposing .db is accepted too.
        self.assertEqual(get_persisted_config(types.SimpleNamespace(db=conn)), saved)

        # save normalizes+redacts the return value without modifying the caller input.
        self.assertEqual(raw["embedding"]["apiKey"], "embedding-PLAINTEXT-SECRET")
        self.assertEqual(raw["vectorStore"]["apiKey"], "chroma-PLAINTEXT-SECRET")

    def test_save_replaces_previous_complete_config_and_rejects_invalid(self) -> None:
        conn = self._new_conn()
        save_persisted_config(conn, {"embedding": {"model": "first"}, "index": {"metric": "l2"}})
        # Saving a partial config resets omitted sections to defaults; it is not merged
        # with the previously persisted value.
        second = save_persisted_config(conn, {"index": {"hnsw": {"m": 8}}})
        self.assertEqual(second["embedding"]["model"], "BAAI/bge-small-zh-v1.5")
        self.assertEqual(second["index"]["metric"], "cosine")
        self.assertEqual(second["index"]["hnsw"]["m"], 8)
        self.assertEqual(get_persisted_config(conn), second)
        before = conn.execute("SELECT value FROM settings WHERE key = ?", (SETTINGS_KEY,)).fetchone()[0]
        with self.assertRaises(ConfigError):
            save_persisted_config(conn, {"index": {"metric": "not-a-metric"}})
        after = conn.execute("SELECT value FROM settings WHERE key = ?", (SETTINGS_KEY,)).fetchone()[0]
        self.assertEqual(before, after)
        # Unrelated settings rows are untouched.
        conn.execute("INSERT OR REPLACE INTO settings(key, value) VALUES ('other', 'keep-me')")
        conn.commit()
        save_persisted_config(conn, {})
        other = conn.execute("SELECT value FROM settings WHERE key = 'other'").fetchone()[0]
        self.assertEqual(other, "keep-me")
        self.assertEqual(get_persisted_config(conn), normalize_config())
        # Saving None writes full defaults.
        self.assertEqual(save_persisted_config(conn, None), normalize_config())

    def test_save_creates_missing_settings_table(self) -> None:
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        # No settings table yet: reading is safe, saving creates it.
        self.assertEqual(get_persisted_config(conn), normalize_config())
        saved = save_persisted_config(conn, {"retrieval": {"knowledge": {"topK": 6}}})
        self.assertEqual(get_persisted_config(conn), saved)
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (SETTINGS_KEY,)).fetchone()
        self.assertEqual(row[0], json.dumps(saved, ensure_ascii=False, sort_keys=True, separators=(",", ":")))

    def test_corrupt_or_legacy_rows_are_safe(self) -> None:
        conn = self._new_conn()
        save_persisted_config(conn, {})
        conn.execute("UPDATE settings SET value = ? WHERE key = ?", ("{not json", SETTINGS_KEY))
        conn.commit()
        self.assertEqual(get_persisted_config(conn), normalize_config())
        conn.execute("UPDATE settings SET value = ? WHERE key = ?", ("[]", SETTINGS_KEY))
        conn.commit()
        self.assertEqual(get_persisted_config(conn), normalize_config())
        conn.execute(
            "UPDATE settings SET value = ? WHERE key = ?",
            (json.dumps({"embedding": {"provider": "nope"}}), SETTINGS_KEY),
        )
        conn.commit()
        self.assertEqual(get_persisted_config(conn), normalize_config())
        # A legacy row containing plaintext keys: read succeeds but never returns secrets.
        legacy = {
            "embedding": {
                "provider": "openai-compatible",
                "endpoint": "https://embed.example.test/v1",
                "apiKey": "LEGACY-EMBED-SECRET",
            },
            "vectorStore": {"apiKey": "LEGACY-CHROMA-SECRET"},
        }
        conn.execute("UPDATE settings SET value = ? WHERE key = ?", (json.dumps(legacy), SETTINGS_KEY))
        conn.commit()
        got = get_persisted_config(conn)
        self.assertEqual(got["embedding"]["apiKey"], "")
        self.assertEqual(got["vectorStore"]["apiKey"], "")
        self.assertNotIn("LEGACY-EMBED-SECRET", json.dumps(got))
        self.assertNotIn("LEGACY-CHROMA-SECRET", json.dumps(got))


# ---------------------------------------------------------------------------
# OpenAI-compatible embedding over real loopback HTTP
# ---------------------------------------------------------------------------


class OpenAICompatibleEmbeddingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.server = MockEmbeddingServer(dimensions=4)
        self.addCleanup(self.server.close)

    def _backend(self, **overrides: object) -> MemoryBackend:
        embedding: dict[str, object] = {
            "provider": "openai-compatible",
            "model": "unit-embed",
            "dimensions": 4,
            "normalize": True,
            "endpoint": self.server.url + "/v1",
            "apiKeyEnv": "MEMORY_BACKEND_TEST_UNSET_ENV",
            "apiKey": "runtime-test-key",
            "batchSize": 2,
            "timeoutMs": 2000,
            "maxInputChars": 8000,
        }
        embedding.update(overrides)
        backend = MemoryBackend({"embedding": embedding})
        self.addCleanup(backend.close)
        return backend

    def test_endpoint_resolution_models_dimensions_auth_batching_and_order(self) -> None:
        server = self.server
        with mock.patch.dict(os.environ, {"MEMORY_BACKEND_TEST_ENV_KEY": "env-key-must-lose"}):
            backend = self._backend(
                endpoint=server.url + "/v1",
                model="unit-embed-v1",
                dimensions=4,
                apiKeyEnv="MEMORY_BACKEND_TEST_ENV_KEY",
                apiKey="runtime-key-wins",
                batchSize=2,
            )
            texts = ["t0", "t1", "t2", "t3", "t4"]
            vectors = backend.embed_documents(texts)
        self.assertEqual(len(vectors), 5)
        self.assertEqual(
            [record["payload"]["input"] for record in server.requests],
            [["t0", "t1"], ["t2", "t3"], ["t4"]],
        )
        for record in server.requests:
            self.assertEqual(record["path"], "/v1/embeddings")
            self.assertEqual(record["authorization"], "Bearer runtime-key-wins")
            self.assertEqual(record["payload"]["model"], "unit-embed-v1")
            self.assertEqual(record["payload"]["dimensions"], 4)
            self.assertEqual(record["payload"]["input"], record["payload"]["input"])
            self.assertIn("application/json", record["headers"].get("content-type", ""))
        for text, vector in zip(texts, vectors):
            expected = normalize_vector(_raw_vector(text, 4))
            for actual_value, expected_value in zip(vector, expected):
                self.assertAlmostEqual(actual_value, expected_value, places=12)
            self.assertAlmostEqual(math.hypot(*vector), 1.0, places=10)
        # The mock returns data[].index in reverse; ordering above proves it was sorted.
        self.assertEqual(vectors[0], normalize_vector(_raw_vector("t0", 4)))

    def test_endpoint_base_full_and_trailing_slash_are_equivalent(self) -> None:
        server = self.server
        endpoints = [
            server.url + "/v1",
            server.url + "/v1/",
            server.url + "/v1/embeddings",
            server.url + "/v1/embeddings/",
            server.url,
        ]
        before = 0
        for endpoint in endpoints:
            with self.subTest(endpoint=endpoint):
                backend = self._backend(
                    endpoint=endpoint, apiKey="", apiKeyEnv="", batchSize=8
                )
                vector = backend.embed_query("t0")
                self.assertEqual(len(vector), 4)
                self.assertAlmostEqual(math.hypot(*vector), 1.0, places=10)
                new_records = server.requests[before:]
                before = len(server.requests)
                self.assertEqual(len(new_records), 1)
                expected_path = "/embeddings" if endpoint == server.url else "/v1/embeddings"
                self.assertEqual(new_records[0]["path"], expected_path)
                self.assertIsNone(new_records[0]["authorization"])

    def test_authorization_falls_back_to_api_key_env_and_is_optional(self) -> None:
        server = self.server
        env_name = "MEMORY_BACKEND_TEST_ENV_KEY"
        with mock.patch.dict(os.environ, {env_name: "env-secret-value"}):
            env_backend = self._backend(apiKey="", apiKeyEnv=env_name, dimensions="auto", batchSize=8)
            vector = env_backend.embed_query("env-auth")
        self.assertEqual(len(vector), 4)
        self.assertEqual(server.requests[-1]["authorization"], "Bearer env-secret-value")
        # dimensions='auto' must not send a dimensions field.
        self.assertNotIn("dimensions", server.requests[-1]["payload"])
        self.assertEqual(env_backend.dimension, 4)
        no_auth_backend = self._backend(apiKey="", apiKeyEnv="", dimensions="auto")
        no_auth_backend.embed_query("no-auth")
        self.assertIsNone(server.requests[-1]["authorization"])
        # A configured runtime key wins even when the env variable is empty.
        with mock.patch.dict(os.environ, {env_name: ""}):
            key_backend = self._backend(apiKey="runtime-key", apiKeyEnv=env_name, dimensions="auto")
            key_backend.embed_query("runtime-auth")
        self.assertEqual(server.requests[-1]["authorization"], "Bearer runtime-key")

    def test_normalize_false_and_max_input_chars(self) -> None:
        server = self.server
        raw_backend = self._backend(normalize=False, batchSize=8, maxInputChars=5)
        raw_vectors = raw_backend.embed_documents(["abcdefghij", "1234567890"])
        self.assertEqual([len(v) for v in raw_vectors], [4, 4])
        self.assertEqual(
            [record["payload"]["input"] for record in server.requests],
            [["abcde", "12345"]],
        )
        self.assertEqual(raw_vectors[0], _raw_vector("abcde", 4))
        self.assertEqual(raw_vectors[1], _raw_vector("12345", 4))
        self.assertNotAlmostEqual(math.hypot(*raw_vectors[0]), 1.0, places=3)

        server.requests.clear()
        normalized_backend = self._backend(normalize=True, batchSize=8, maxInputChars=5)
        vector = normalized_backend.embed_query("abcdefghij")
        self.assertEqual(server.requests[-1]["payload"]["input"], ["abcde"])
        self.assertAlmostEqual(math.hypot(*vector), 1.0, places=10)

    def test_empty_and_invalid_inputs_do_not_send_requests(self) -> None:
        server = self.server
        backend = self._backend()
        self.assertEqual(backend.embed_documents([]), [])
        self.assertEqual(server.requests, [])
        self.assertFalse(backend.initialized)
        for bad_call in (
            lambda: backend.embed_documents("a single string"),
            lambda: backend.embed_documents([1, 2]),
            lambda: backend.embed_documents(["ok", "   "]),
            lambda: backend.embed_query(""),
            lambda: backend.embed_query("   "),
            lambda: backend.embed_query(None),
        ):
            with self.subTest(call=bad_call):
                with self.assertRaises(MemoryBackendError) as context:
                    bad_call()
                self.assertIsInstance(context.exception, MemoryBackendError)
        self.assertEqual(server.requests, [])
        self.assertFalse(backend.initialized)

    def test_transient_server_error_is_retried_once(self) -> None:
        server = self.server

        def fail_first(record: dict) -> tuple[int, dict]:
            if len(server.requests) == 1:
                return 500, {"error": {"message": "temporary outage"}}
            return server.echo(record)

        server.responder = fail_first
        backend = self._backend(batchSize=2)
        vectors = backend.embed_documents(["alpha", "beta"])
        self.assertEqual(len(vectors), 2)
        self.assertEqual(len(server.requests), 2)
        self.assertEqual(server.requests[0]["payload"]["input"], ["alpha", "beta"])
        self.assertEqual(server.requests[1]["payload"]["input"], ["alpha", "beta"])
        for vector in vectors:
            self.assertAlmostEqual(math.hypot(*vector), 1.0, places=10)

    def test_persistent_http_error_raises_after_two_attempts_without_leaking_key(self) -> None:
        server = self.server
        secret = "sk-this-must-never-be-logged"

        def unauthorized(record: dict) -> tuple[int, dict]:
            return 401, {"error": {"message": f"invalid key {secret}"}}

        server.responder = unauthorized
        backend = self._backend(apiKey=secret, batchSize=4, timeoutMs=2000)
        with self.assertRaises(MemoryBackendError) as context:
            backend.embed_documents(["alpha"])
        message = str(context.exception)
        self.assertEqual(len(server.requests), 2)
        self.assertIn("HTTP 401", message)
        self.assertIn("after 2 attempts", message)
        self.assertNotIn(secret, message)
        self.assertIn("***", message)
        self.assertNotIsInstance(context.exception, DimensionMismatchError)

    def test_invalid_json_is_retried_then_reported_clearly(self) -> None:
        server = self.server
        server.responder = lambda record: (200, b"<html>this is not JSON</html>")
        backend = self._backend(batchSize=4, timeoutMs=2000)
        with self.assertRaises(MemoryBackendError) as context:
            backend.embed_query("alpha")
        message = str(context.exception)
        self.assertEqual(len(server.requests), 2)
        self.assertIn("not valid JSON", message)
        self.assertIn("after 2 attempts", message)

    def test_timeout_is_per_attempt_and_the_second_attempt_can_succeed(self) -> None:
        server = self.server

        def slow_first(record: dict) -> tuple[int, dict]:
            if len(server.requests) == 1:
                time.sleep(0.6)
            return server.echo(record)

        server.responder = slow_first
        backend = self._backend(batchSize=2, timeoutMs=150)
        started = time.monotonic()
        vectors = backend.embed_documents(["alpha", "beta"])
        elapsed = time.monotonic() - started
        self.assertEqual(len(vectors), 2)
        self.assertEqual(len(server.requests), 2)
        self.assertGreaterEqual(elapsed, 0.13)
        self.assertLess(elapsed, 3.0)
        for vector in vectors:
            self.assertAlmostEqual(math.hypot(*vector), 1.0, places=10)


# ---------------------------------------------------------------------------
# Local Chroma + custom HNSW using the mock OpenAI-compatible provider
# ---------------------------------------------------------------------------


@unittest.skipUnless(HAS_CHROMADB, "chromadb is not installed")
class LocalChromaWithOpenAIEmbeddingTests(_TempDirTestCase):
    def test_custom_hnsw_metadata_names_roundtrip_and_status(self) -> None:
        server = MockEmbeddingServer(dimensions=4)
        self.addCleanup(server.close)
        workbench = self.root / ".workbench"
        workbench.mkdir()
        db_path = workbench / "workbench.db"
        cfg = {
            "embedding": {
                "provider": "openai-compatible",
                "model": "mock-embed-v1",
                "dimensions": 4,
                "normalize": True,
                "endpoint": server.url + "/v1",
                "apiKey": "runtime-local-key",
                "apiKeyEnv": "MEMORY_BACKEND_TEST_UNSET_LOCAL_ENV",
                "batchSize": 2,
                "timeoutMs": 3000,
            },
            "vectorStore": {"provider": "chroma-local", "collectionPrefix": "customwb"},
            "index": {"metric": "ip", "hnsw": {"m": 8, "efConstruction": 64, "efSearch": 32}},
        }
        backend = MemoryBackend(cfg, None, str(db_path), str(self.root / "model-cache"))
        self.addCleanup(backend.close)
        self.assertFalse(backend.initialized)
        self.assertEqual(
            backend.vector_store_path.resolve(), (workbench / "cache" / "chroma").resolve()
        )
        self.assertFalse((workbench / "cache" / "chroma").exists())

        names = collection_names(cfg)
        self.assertEqual(names[0], f"customwb_knowledge_v2_{config_fingerprint(cfg)[:12]}")
        self.assertEqual(names[1], f"customwb_memory_v2_{config_fingerprint(cfg)[:12]}")
        knowledge = backend.knowledge_collection
        memory = backend.memory_collection
        self.assertTrue(backend.initialized)
        self.assertEqual(knowledge.name, names[0])
        self.assertEqual(memory.name, names[1])
        self.assertEqual(backend.client, backend.client)
        self.assertTrue((workbench / "cache" / "chroma").is_dir())
        self.assertEqual(backend.dimension, 4)

        hnsw = dict(knowledge.configuration["hnsw"])
        self.assertEqual(hnsw["space"], "ip")
        self.assertEqual(hnsw["max_neighbors"], 8)
        self.assertEqual(hnsw["ef_construction"], 64)
        self.assertEqual(hnsw["ef_search"], 32)
        for collection in (knowledge, memory):
            metadata = dict(collection.metadata or {})
            self.assertEqual(metadata["workbenchFingerprint"], config_fingerprint(cfg))
            self.assertEqual(metadata["embeddingModel"], "mock-embed-v1")
            self.assertEqual(metadata["embeddingDimension"], 4)
            self.assertIs(metadata["embeddingNormalize"], True)
            self.assertEqual(metadata["embeddingProvider"], "openai-compatible")
            self.assertEqual(metadata["indexMetric"], "ip")

        texts = ["alpha", "beta", "gamma", "delta", "epsilon"]
        vectors = backend.embed_documents(texts)
        self.assertEqual(len(vectors), 5)
        self.assertEqual([len(r["payload"]["input"]) for r in server.requests], [2, 2, 1])
        for record in server.requests:
            self.assertEqual(record["path"], "/v1/embeddings")
            self.assertEqual(record["authorization"], "Bearer runtime-local-key")
            self.assertEqual(record["payload"]["model"], "mock-embed-v1")
            self.assertEqual(record["payload"]["dimensions"], 4)
        for text, vector in zip(texts, vectors):
            self.assertEqual(len(vector), 4)
            self.assertAlmostEqual(math.hypot(*vector), 1.0, places=10)
            expected = normalize_vector(_raw_vector(text, 4))
            for actual_value, expected_value in zip(vector, expected):
                self.assertAlmostEqual(actual_value, expected_value, places=12)
        ids = [f"k{i}" for i in range(len(texts))]
        knowledge.upsert(
            ids=ids,
            embeddings=vectors,
            documents=texts,
            metadatas=[{"projectId": "p1"} for _ in texts],
        )
        self.assertEqual(knowledge.count(), 5)
        self.assertEqual(memory.count(), 0)
        query = backend.embed_query("alpha")
        result = knowledge.query(
            query_embeddings=[query],
            n_results=3,
            where={"projectId": "p1"},
            include=["documents", "distances"],
        )
        self.assertEqual(result["ids"][0][0], "k0")
        self.assertEqual(result["documents"][0][0], "alpha")

        status = backend.status()
        self.assertEqual(status["mode"], "semantic-openai-compatible-chroma")
        self.assertEqual(status["provider"], "openai-compatible")
        self.assertEqual(status["vectorStore"], "chroma-local")
        self.assertEqual(status["model"], "mock-embed-v1")
        self.assertEqual(status["dimension"], 4)
        self.assertIs(status["fallback"], False)
        self.assertEqual(status["index"], "chroma-hnsw-ip")
        self.assertEqual(status["indexMetric"], "ip")
        self.assertEqual(status["metric"], "ip")
        self.assertEqual(status["hnsw"], {"m": 8, "efConstruction": 64, "efSearch": 32})
        self.assertEqual(status["fingerprint"], config_fingerprint(cfg))
        self.assertEqual(status["collections"], {"knowledge": names[0], "memory": names[1]})
        self.assertEqual(status["counts"], {"knowledge": 5, "memory": 0})
        self.assertEqual(status["knowledgeCount"], 5)
        self.assertEqual(status["memoryCount"], 0)
        self.assertTrue(status["countsComplete"])
        self.assertIs(status["normalize"], True)
        self.assertNotIn("modelCacheDir", status)
        # Runtime-only API keys must never appear in status output.
        self.assertNotIn("runtime-local-key", json.dumps(status))
        self.assertNotIn("apiKey", status)
        # The mock received only the three document batches plus the one query call.
        self.assertEqual(len(server.requests), 4)

    def test_auto_dimension_status_probe_upgrades_collection_metadata(self) -> None:
        server = MockEmbeddingServer(dimensions=4)
        self.addCleanup(server.close)
        workbench = self.root / ".workbench"
        workbench.mkdir()
        cfg = {
            "embedding": {
                "provider": "openai-compatible",
                "model": "mock-auto-embed",
                "dimensions": "auto",
                "endpoint": server.url + "/v1",
                "apiKeyEnv": "",
                "batchSize": 8,
                "timeoutMs": 3000,
            },
            "vectorStore": {"provider": "chroma-local", "collectionPrefix": "autodim"},
        }
        backend = MemoryBackend(cfg, None, str(workbench / "workbench.db"), str(self.root / "models"))
        self.addCleanup(backend.close)
        # Opening the collection with dimensions='auto' does not call the provider.
        self.assertEqual(backend.knowledge_collection.metadata["embeddingDimension"], "auto")
        self.assertEqual(backend.memory_collection.metadata["embeddingDimension"], "auto")
        self.assertIsNone(backend.dimension)
        self.assertEqual(server.requests, [])

        # status() resolves the unknown dimension with one short probe and then
        # persists the actual dimension into both collections' metadata.
        first_status = backend.status()
        self.assertEqual(first_status["dimension"], 4)
        self.assertEqual(first_status["counts"], {"knowledge": 0, "memory": 0})
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(server.requests[0]["payload"]["input"], ["memory backend status probe"])
        self.assertNotIn("dimensions", server.requests[0]["payload"])
        self.assertEqual(backend.dimension, 4)
        for collection in (backend.knowledge_collection, backend.memory_collection):
            self.assertEqual(collection.metadata["embeddingDimension"], 4)
            self.assertEqual(collection.metadata["embeddingModel"], "mock-auto-embed")
            self.assertEqual(collection.metadata["workbenchFingerprint"], config_fingerprint(cfg))

        # Once resolved, further status calls do not probe again.
        second_status = backend.status()
        self.assertEqual(second_status["dimension"], 4)
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(backend.embed_query("alpha")[:4], normalize_vector(_raw_vector("alpha", 4)))
        self.assertEqual(len(server.requests), 2)


@unittest.skipUnless(HAS_CHROMADB, "chromadb is not installed")
class HttpClientConstructionTests(unittest.TestCase):
    def test_httpclient_receives_parsed_url_headers_tenant_and_database(self) -> None:
        fake_client = mock.MagicMock()
        cfg = {
            "embedding": {"provider": "openai-compatible", "endpoint": "https://embed.example.test/v1"},
            "vectorStore": {
                "provider": "chroma-http",
                "url": "https://chroma.example.test:9443/",
                "tenant": "tenant-x",
                "database": "database-x",
                "apiKey": "runtime-chroma-key",
                "apiKeyEnv": "MEMORY_BACKEND_TEST_CHROMA_ENV",
                "headers": {"X-Custom": "yes"},
            },
        }
        backend = MemoryBackend(cfg)
        self.addCleanup(backend.close)
        with mock.patch("chromadb.HttpClient", return_value=fake_client) as patched:
            with mock.patch.dict(os.environ, {"MEMORY_BACKEND_TEST_CHROMA_ENV": "env-chroma-key"}):
                client = backend.client
        self.assertIs(client, fake_client)
        args, kwargs = patched.call_args
        self.assertEqual(args, ())
        self.assertEqual(
            set(kwargs), {"host", "port", "ssl", "headers", "tenant", "database"}
        )
        self.assertEqual(kwargs["host"], "chroma.example.test")
        self.assertEqual(kwargs["port"], 9443)
        self.assertIs(kwargs["ssl"], True)
        self.assertEqual(kwargs["tenant"], "tenant-x")
        self.assertEqual(kwargs["database"], "database-x")
        self.assertEqual(kwargs["headers"]["X-Custom"], "yes")
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer runtime-chroma-key")
        self.assertNotIn("env-chroma-key", json.dumps(kwargs["headers"]))
        self.assertIsNone(backend.vector_store_path)
        # Only .client was touched: no embedder/model was initialized.
        self.assertFalse(backend.initialized)
        fake_client.close.assert_not_called()
        backend.close()
        backend.close()
        fake_client.close.assert_called_once_with()

    def test_httpclient_default_ports_and_ssl_from_scheme(self) -> None:
        cases = [
            ("http://127.0.0.1", 8000, False),
            ("http://127.0.0.1:80", 80, False),
            ("https://chroma.example.test", 443, True),
            ("https://chroma.example.test:8443", 8443, True),
        ]
        for url, expected_port, expected_ssl in cases:
            with self.subTest(url=url):
                fake_client = mock.MagicMock()
                backend = MemoryBackend(
                    {
                        "embedding": {
                            "provider": "openai-compatible",
                            "endpoint": "https://embed.example.test/v1",
                        },
                        "vectorStore": {
                            "provider": "chroma-http",
                            "url": url,
                            "apiKeyEnv": "",
                        },
                    }
                )
                with mock.patch("chromadb.HttpClient", return_value=fake_client) as patched:
                    self.assertIs(backend.client, fake_client)
                kwargs = patched.call_args.kwargs
                self.assertEqual(kwargs["host"], "chroma.example.test" if "chroma." in url else "127.0.0.1")
                self.assertEqual(kwargs["port"], expected_port)
                self.assertIs(kwargs["ssl"], expected_ssl)
                self.assertEqual(kwargs["tenant"], "default_tenant")
                self.assertEqual(kwargs["database"], "default_database")
                self.assertEqual(kwargs["headers"], {})
                backend.close()


# ---------------------------------------------------------------------------
# FastEmbed + real local Chroma (slow smoke; optional dependencies)
# ---------------------------------------------------------------------------


@unittest.skipUnless(HAS_CHROMADB and HAS_FASTEMBED, "chromadb/fastembed are not installed")
class FastEmbedLocalTests(_TempDirTestCase):
    @unittest.skipUnless(MODEL_DIR.is_dir(), "local FastEmbed model cache is missing")
    def test_default_fastembed_legacy_collection_upgrade_roundtrip_and_status(self) -> None:
        import chromadb  # imported only for seeding the legacy collection

        workbench = self.root / ".workbench"
        workbench.mkdir()
        db_path = workbench / "workbench.db"
        vector_dir = workbench / "cache" / "chroma"

        # Seed exactly what the old sidecar produced: legacy names, legacy metadata,
        # an already-indexed 512-d fastembed vector and no backend fingerprint.
        old_client = chromadb.PersistentClient(
            path=str(vector_dir), settings=chromadb.Settings(anonymized_telemetry=False)
        )
        try:
            old_collection = old_client.get_or_create_collection(
                "workbench_knowledge", metadata={"hnsw:space": "cosine"}
            )
            legacy_vector = [0.0] * 512
            legacy_vector[0] = 1.0
            old_collection.add(
                ids=["legacy-1"],
                embeddings=[legacy_vector],
                documents=["legacy document"],
                metadatas=[{"projectId": "p1"}],
            )
            self.assertEqual(old_collection.count(), 1)
        finally:
            old_client.close()

        backend = MemoryBackend(normalize_config(), None, str(db_path), str(MODEL_DIR))
        self.addCleanup(backend.close)
        self.assertFalse(backend.initialized)
        knowledge = backend.knowledge_collection
        memory = backend.memory_collection
        self.assertTrue(backend.initialized)
        self.assertEqual(knowledge.name, "workbench_knowledge")
        self.assertEqual(memory.name, "workbench_memory")
        self.assertEqual(knowledge.count(), 1)  # legacy data survives
        self.assertEqual(memory.count(), 0)
        self.assertTrue((workbench / "cache" / "chroma").is_dir())
        self.assertEqual(backend.vector_store_path.resolve(), vector_dir.resolve())
        self.assertTrue(hasattr(backend.client, "get_or_create_collection"))

        for collection in (knowledge, memory):
            metadata = dict(collection.metadata or {})
            self.assertEqual(metadata["workbenchFingerprint"], config_fingerprint())
            self.assertEqual(metadata["embeddingModel"], "BAAI/bge-small-zh-v1.5")
            self.assertEqual(metadata["embeddingDimension"], 512)
            self.assertIs(metadata["embeddingNormalize"], True)
            self.assertEqual(metadata["embeddingProvider"], "fastembed")
            self.assertEqual(metadata["indexMetric"], "cosine")
            hnsw = dict(collection.configuration["hnsw"])
            self.assertEqual(hnsw["space"], "cosine")
            self.assertEqual(hnsw["max_neighbors"], 16)
            self.assertEqual(hnsw["ef_construction"], 100)
            self.assertEqual(hnsw["ef_search"], 100)
        # The old sidecar's hnsw:* metadata key is superseded by typed configuration.
        self.assertNotIn("hnsw:space", dict(knowledge.metadata or {}))

        docs = [
            "差旅报销需要提交发票和审批单。",
            "公司食堂每天中午供应午餐套餐。",
            "新员工入职需要领取电脑和工牌。",
        ]
        vectors = backend.embed_documents(docs)
        self.assertEqual(len(vectors), 3)
        for vector in vectors:
            self.assertEqual(len(vector), 512)
            self.assertAlmostEqual(math.hypot(*vector), 1.0, places=5)
        query = backend.embed_query("出差发票怎么报销")
        self.assertEqual(len(query), 512)
        self.assertAlmostEqual(math.hypot(*query), 1.0, places=5)
        self.assertEqual(backend.dimension, 512)
        similarities = [sum(a * b for a, b in zip(query, vector)) for vector in vectors]
        self.assertEqual(max(range(len(docs)), key=similarities.__getitem__), 0)
        self.assertGreater(similarities[0], similarities[1])

        knowledge.upsert(
            ids=["k1", "k2", "k3"],
            embeddings=vectors,
            documents=docs,
            metadatas=[{"projectId": "p1"} for _ in docs],
        )
        self.assertEqual(knowledge.count(), 4)
        result = knowledge.query(
            query_embeddings=[query],
            n_results=2,
            where={"projectId": "p1"},
            include=["documents", "distances"],
        )
        self.assertEqual(result["documents"][0][0], docs[0])

        status = backend.status()
        self.assertEqual(status["mode"], "semantic-fastembed-chroma")
        self.assertEqual(status["provider"], "fastembed")
        self.assertEqual(status["model"], "BAAI/bge-small-zh-v1.5")
        self.assertEqual(status["dimension"], 512)
        self.assertIs(status["fallback"], False)
        self.assertEqual(status["index"], "chroma-hnsw-cosine")
        self.assertEqual(status["indexMetric"], "cosine")
        self.assertEqual(status["hnsw"], {"m": 16, "efConstruction": 100, "efSearch": 100})
        self.assertEqual(status["fingerprint"], config_fingerprint())
        self.assertEqual(
            status["collections"],
            {"knowledge": "workbench_knowledge", "memory": "workbench_memory"},
        )
        self.assertEqual(status["counts"], {"knowledge": 4, "memory": 0})
        self.assertEqual(status["knowledgeCount"], 4)
        self.assertEqual(status["memoryCount"], 0)
        self.assertEqual(Path(status["modelCacheDir"]).resolve(), MODEL_DIR.resolve())
        self.assertTrue(status["countsComplete"])

        backend.close()
        backend.close()  # idempotent
        self.assertTrue(backend.closed)
        self.assertFalse(backend.initialized)
        for operation in (
            lambda: backend.status(),
            lambda: backend.embed_query("anything"),
            lambda: backend.embed_documents(["anything"]),
            lambda: backend.knowledge_collection,
            lambda: backend.memory_collection,
            lambda: backend.client,
            backend.initialize,
        ):
            with self.assertRaises(MemoryBackendError):
                operation()

    @unittest.skipUnless(MODEL_DIR.is_dir(), "local FastEmbed model cache is missing")
    def test_fastembed_numeric_dimensions_must_match_or_raise(self) -> None:
        workbench = self.root / ".workbench"
        workbench.mkdir()
        backend = MemoryBackend(
            {"embedding": {"dimensions": 768}},
            None,
            str(workbench / "workbench.db"),
            str(MODEL_DIR),
        )
        self.addCleanup(backend.close)
        with self.assertRaises(DimensionMismatchError) as context:
            backend.embed_query("dimension probe")
        message = str(context.exception)
        self.assertIn("768", message)
        self.assertIn("512", message)
        self.assertIn("fastembed", message.lower())
        # The model is FastEmbed's 512-d BGE; no 768-d collection was created.
        self.assertFalse((workbench / "cache" / "chroma").exists())


# ---------------------------------------------------------------------------
# Real Chroma HTTP server started via the installed chroma.exe CLI
# ---------------------------------------------------------------------------


@unittest.skipUnless(HAS_CHROMADB, "chromadb is not installed")
@unittest.skipUnless(CHROMA_EXE.exists(), f"Chroma CLI not found at {CHROMA_EXE}")
class ChromaHttpIntegrationTests(_TempDirTestCase):
    def test_real_chroma_http_server_custom_hnsw_roundtrip_and_reopen(self) -> None:
        server = MockEmbeddingServer(dimensions=4)
        self.addCleanup(server.close)
        chroma = ChromaCliServer(self.root)
        self.addCleanup(chroma.close)
        cfg = {
            "embedding": {
                "provider": "openai-compatible",
                "model": "http-embed",
                "dimensions": 4,
                "normalize": True,
                "endpoint": server.url + "/v1",
                "apiKey": "runtime-embed-key",
                "apiKeyEnv": "",
                "batchSize": 2,
                "timeoutMs": 3000,
            },
            "vectorStore": {
                "provider": "chroma-http",
                "url": chroma.url,
                "tenant": "default_tenant",
                "database": "default_database",
                "apiKey": "chroma-test-key",
                "apiKeyEnv": "",
                "headers": {"X-Workbench-Test": "yes"},
                "collectionPrefix": "httpwb",
            },
            "index": {"metric": "cosine", "hnsw": {"m": 12, "efConstruction": 80, "efSearch": 40}},
        }
        names = collection_names(cfg)
        fingerprint = config_fingerprint(cfg)
        self.assertEqual(names[0], f"httpwb_knowledge_v2_{fingerprint[:12]}")
        self.assertEqual(names[1], f"httpwb_memory_v2_{fingerprint[:12]}")

        backend = MemoryBackend(cfg, None, None, None)
        self.addCleanup(backend.close)
        self.assertIsNone(backend.vector_store_path)
        self.assertFalse(backend.initialized)
        backend.initialize()
        self.assertTrue(backend.initialized)
        knowledge = backend.knowledge_collection
        memory = backend.memory_collection
        self.assertEqual(knowledge.name, names[0])
        self.assertEqual(memory.name, names[1])
        self.assertTrue(hasattr(backend.client, "get_or_create_collection"))
        for collection in (knowledge, memory):
            hnsw = dict(collection.configuration["hnsw"])
            self.assertEqual(hnsw["space"], "cosine")
            self.assertEqual(hnsw["max_neighbors"], 12)
            self.assertEqual(hnsw["ef_construction"], 80)
            self.assertEqual(hnsw["ef_search"], 40)
            metadata = dict(collection.metadata or {})
            self.assertEqual(metadata["workbenchFingerprint"], fingerprint)
            self.assertEqual(metadata["embeddingModel"], "http-embed")
            self.assertEqual(metadata["embeddingDimension"], 4)
            self.assertIs(metadata["embeddingNormalize"], True)
            self.assertEqual(metadata["embeddingProvider"], "openai-compatible")
            self.assertEqual(metadata["indexMetric"], "cosine")

        texts = ["alpha", "beta", "gamma", "delta", "epsilon"]
        vectors = backend.embed_documents(texts)
        self.assertEqual(len(vectors), 5)
        self.assertEqual([len(r["payload"]["input"]) for r in server.requests], [2, 2, 1])
        knowledge.upsert(
            ids=[f"h{i}" for i in range(5)],
            embeddings=vectors,
            documents=texts,
            metadatas=[{"projectId": "p1"} for _ in texts],
        )
        self.assertEqual(knowledge.count(), 5)
        query = backend.embed_query("gamma")
        result = knowledge.query(
            query_embeddings=[query],
            n_results=2,
            where={"projectId": "p1"},
            include=["documents", "distances"],
        )
        self.assertEqual(result["ids"][0][0], "h2")
        self.assertEqual(result["documents"][0][0], "gamma")

        status = backend.status()
        self.assertEqual(status["mode"], "semantic-openai-compatible-chroma-http")
        self.assertEqual(status["provider"], "openai-compatible")
        self.assertEqual(status["vectorStore"], "chroma-http")
        self.assertEqual(status["model"], "http-embed")
        self.assertEqual(status["dimension"], 4)
        self.assertIs(status["fallback"], False)
        self.assertEqual(status["index"], "chroma-hnsw-cosine")
        self.assertEqual(status["indexMetric"], "cosine")
        self.assertEqual(status["hnsw"], {"m": 12, "efConstruction": 80, "efSearch": 40})
        self.assertEqual(status["fingerprint"], fingerprint)
        self.assertEqual(status["collections"], {"knowledge": names[0], "memory": names[1]})
        self.assertEqual(status["counts"], {"knowledge": 5, "memory": 0})
        self.assertEqual(status["knowledgeCount"], 5)
        self.assertEqual(status["memoryCount"], 0)
        self.assertNotIn("http-embed", json.dumps({"apiKey": cfg["embedding"]["apiKey"]}))
        self.assertNotIn("runtime-embed-key", json.dumps(status))
        backend.close()
        self.assertTrue(backend.closed)

        # A fresh backend with the same config reuses the same remote/versioned
        # collections: no new collection family, persisted count remains 5.
        reopened = MemoryBackend(cfg, None, None, None)
        self.addCleanup(reopened.close)
        reopened.initialize()
        self.assertEqual(reopened.knowledge_collection.name, names[0])
        self.assertEqual(reopened.knowledge_collection.count(), 5)
        self.assertEqual(reopened.memory_collection.count(), 0)
        reopened_query = reopened.embed_query("gamma")
        result = reopened.knowledge_collection.query(
            query_embeddings=[reopened_query],
            n_results=1,
            include=["documents"],
        )
        self.assertEqual(result["documents"][0][0], "gamma")
        reopened_status = reopened.status()
        self.assertEqual(reopened_status["fingerprint"], fingerprint)
        self.assertEqual(reopened_status["counts"]["knowledge"], 5)
        self.assertEqual(reopened_status["counts"]["memory"], 0)
        self.assertIs(reopened_status["fallback"], False)


if __name__ == "__main__":
    unittest.main(verbosity=2)
