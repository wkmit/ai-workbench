"""Custom HTTP headers for external embedding and Chroma providers."""
import json
import os
import pathlib
import shutil
import sqlite3
import tempfile
import unittest

import memory_backend
from test_memory_backend import MockEmbeddingServer


class CustomHeaderTests(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="wb-custom-headers-"))
        self.db_path = self.root / ".workbench" / "workbench.db"
        self.db_path.parent.mkdir(parents=True)
        self.conn = sqlite3.connect(self.db_path)
        self.conn.execute("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)")
        self.conn.commit()
        self.server = MockEmbeddingServer(dimensions=4)
        self.seen = []

        def responder(record):
            self.seen.append(record)
            inputs = (record.get("payload") or {}).get("input") or []
            return 200, {"object": "list", "data": [
                {"index": i, "embedding": [1.0, 0.0, 0.0, 0.0]} for i in range(len(inputs))
            ]}

        self.server.responder = responder

    def tearDown(self):
        self.server.close()
        self.conn.close()
        shutil.rmtree(self.root, ignore_errors=True)

    def external_config(self, api_key="runtime-secret"):
        cfg = memory_backend.normalize_config()
        cfg["embedding"].update({
            "provider": "openai-compatible", "model": "custom-embed", "dimensions": 4,
            "endpoint": self.server.url + "/v1/embeddings", "apiKey": api_key,
            "apiKeyEnv": "WB_CUSTOM_HEADER_UNUSED_KEY", "headers": {
                "X-Tenant": "tenant-a", "api-key": "{apiKey}",
            },
        })
        return cfg

    def test_embedding_custom_headers_resolve_api_key_placeholder(self):
        os.environ.pop("WB_CUSTOM_HEADER_UNUSED_KEY", None)
        cfg = memory_backend.normalize_config(self.external_config("runtime-secret"))
        backend = memory_backend.MemoryBackend(cfg, self.conn, str(self.db_path), self.root / "models")
        try:
            self.assertEqual(backend.embed_query("hello"), [1.0, 0.0, 0.0, 0.0])
        finally:
            backend.close()
        headers = self.seen[0]["headers"]
        self.assertEqual(headers.get("x-tenant"), "tenant-a")
        self.assertEqual(headers.get("api-key"), "runtime-secret")
        self.assertNotIn("authorization", headers)

    def test_placeholder_without_key_surfaces_clear_error(self):
        os.environ.pop("WB_CUSTOM_HEADER_UNUSED_KEY", None)
        cfg = memory_backend.normalize_config(self.external_config(""))
        backend = memory_backend.MemoryBackend(cfg, self.conn, str(self.db_path), self.root / "models")
        try:
            with self.assertRaises(memory_backend.MemoryBackendError) as raised:
                backend.embed_query("hello")
            self.assertIn("{apiKey}", str(raised.exception))
        finally:
            backend.close()

    def test_header_templates_persist_without_plaintext_secret(self):
        cfg = self.external_config("must-not-appear-in-database")
        saved = memory_backend.save_persisted_config(self.conn, cfg)
        raw = self.conn.execute(
            "SELECT value FROM settings WHERE key = ?", (memory_backend.SETTINGS_KEY,)
        ).fetchone()[0]
        self.assertNotIn("must-not-appear-in-database", raw)
        self.assertEqual(saved["embedding"]["headers"], {"X-Tenant": "tenant-a", "api-key": "{apiKey}"})

    def test_chroma_custom_headers_and_bearer_default(self):
        cfg = memory_backend.normalize_config({
            "vectorStore": {
                "provider": "chroma-http", "url": "http://127.0.0.1:8000",
                "apiKey": "chroma-secret",
                "headers": {"X-Scope": "tenant-a", "api-key": "{apiKey}"},
            }
        })
        backend = memory_backend.MemoryBackend(cfg, self.conn, str(self.db_path), self.root / "models")
        try:
            headers = backend._chroma_headers()
            self.assertEqual(headers, {"X-Scope": "tenant-a", "api-key": "chroma-secret"})
            cfg["vectorStore"]["headers"] = {"X-Scope": "tenant-a"}
            bearer_backend = memory_backend.MemoryBackend(cfg, self.conn, str(self.db_path), self.root / "models")
            try:
                self.assertEqual(bearer_backend._chroma_headers(), {
                    "X-Scope": "tenant-a", "Authorization": "Bearer chroma-secret",
                })
            finally:
                bearer_backend.close()
        finally:
            backend.close()


if __name__ == "__main__":
    unittest.main()
