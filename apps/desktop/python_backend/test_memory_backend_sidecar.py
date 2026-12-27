"""Sidecar integration: external OpenAI-compatible embedding + external Chroma HTTP."""
import copy
import json
import os
import pathlib
import shutil
import sqlite3
import tempfile
import unittest

import memory_backend
from test_memory_backend import ChromaCliServer, MockEmbeddingServer

import sidecar


class ExternalMemoryBackendIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.embedding_server = MockEmbeddingServer(dimensions=4)
        cls.embedding_server.responder = cls.respond_embedding
        cls.chroma_server = ChromaCliServer(pathlib.Path(tempfile.mkdtemp(prefix="wb-chroma-http-")))
        cls.old_key = os.environ.get("WB_TEST_EMBED_KEY")
        os.environ["WB_TEST_EMBED_KEY"] = "test-embed-key"

    @classmethod
    def tearDownClass(cls):
        cls.chroma_server.close()
        cls.embedding_server.close()
        if cls.old_key is None:
            os.environ.pop("WB_TEST_EMBED_KEY", None)
        else:
            os.environ["WB_TEST_EMBED_KEY"] = cls.old_key
        shutil.rmtree(cls.chroma_server.root, ignore_errors=True)

    @staticmethod
    def respond_embedding(record):
        if record["authorization"] != "Bearer test-embed-key":
            return 401, {"error": {"message": "bad api key"}}
        if record["path"] != "/v1/embeddings":
            return 404, {"error": {"message": "bad path"}}
        payload = record["payload"] or {}
        if payload.get("model") != "mock-embed-4" or payload.get("dimensions") != 4:
            return 400, {"error": {"message": "bad model/dimensions"}}
        data = []
        for index, text in enumerate(payload.get("input") or []):
            vector = [float(text.count(word) + 0.01) for word in ("报销", "发票", "审批", "食堂")]
            data.append({"index": index, "embedding": vector})
        return 200, {"object": "list", "data": data, "model": payload.get("model")}

    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="wb-external-memory-"))
        workbench = self.root / ".workbench"
        workbench.mkdir(parents=True)
        self.db_path = workbench / "workbench.db"
        conn = sqlite3.connect(self.db_path)
        conn.executescript("""
          CREATE TABLE documents(id TEXT, project_id TEXT, title TEXT, content TEXT, enabled INT);
          CREATE TABLE knowledge_chunks(id TEXT, project_id TEXT, document_id TEXT, chunk_index INT,
                                        content TEXT, embedding_json TEXT, created_at TEXT, updated_at TEXT);
          CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE memory_items(id TEXT, project_id TEXT, layer TEXT, kind TEXT, title TEXT, content TEXT,
            business_unit_id TEXT, version_id TEXT, source_kind TEXT, source_id TEXT, confidence REAL,
            status TEXT, created_at TEXT, updated_at TEXT);
        """)
        conn.execute("INSERT INTO documents VALUES (?,?,?,?,1)", (
            "d1", "p1", "费用报销制度", "员工出差费用报销需要提交发票并经部门负责人审批。"))
        conn.execute("INSERT INTO documents VALUES (?,?,?,?,1)", (
            "d2", "p1", "员工食堂指南", "公司食堂每天中午供应套餐。"))
        conn.execute("INSERT INTO memory_items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
            "m1", "p1", "project", "overview", "费用报销流程", "出差报销发票申请与审批流程。",
            "", None, "auto", "x", 1.0, "active", "", "2025-01-01"))
        conn.execute("INSERT INTO memory_items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
            "m2", "p1", "project", "overview", "食堂午餐安排", "公司食堂午餐时间和菜单。",
            "", None, "auto", "x", 1.0, "active", "", "2025-01-01"))
        conn.commit()
        conn.close()
        self.store = sidecar.Store(str(self.db_path))

    def tearDown(self):
        try:
            self.store._reset_semantic_backend()
            self.store.db.close()
        finally:
            shutil.rmtree(self.root, ignore_errors=True)

    def external_config(self):
        config = memory_backend.get_persisted_config(self.store.db)
        config["embedding"].update({
            "provider": "openai-compatible", "model": "mock-embed-4", "dimensions": 4,
            "endpoint": self.embedding_server.url + "/v1", "apiKeyEnv": "WB_TEST_EMBED_KEY",
            "batchSize": 2, "timeoutMs": 5000,
        })
        config["vectorStore"].update({
            "provider": "chroma-http", "url": self.chroma_server.url,
            "tenant": "default_tenant", "database": "default_database",
            "collectionPrefix": "workbench_http_test",
        })
        config["index"] = {"metric": "cosine", "hnsw": {"m": 8, "efConstruction": 64, "efSearch": 32}}
        config["retrieval"]["knowledge"] = {"topK": 1, "candidateK": 10, "minScore": 0.0}
        config["retrieval"]["memory"] = {"project": 1, "version": 1, "session": 1}
        config["fallback"] = {"policy": "off", "strict": True}
        return config

    def test_external_embedding_and_external_chroma_rank_with_configured_top_k(self):
        saved = self.store.memory_backend_save(self.external_config())
        self.assertEqual(saved["embedding"]["provider"], "openai-compatible")
        self.assertEqual(saved["vectorStore"]["provider"], "chroma-http")
        self.assertEqual(saved["embedding"]["apiKey"], "")
        self.store.reindex_knowledge("p1")
        hits = self.store.search_knowledge("p1", "出差的发票应该怎么报销", None)
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0]["documentId"], "d1")
        memory = self.store.retrieve_memory("p1", "s1", None, "出差报销发票审批")["layers"]["project"]
        self.assertEqual(memory[0]["id"], "m1")
        self.assertEqual(len(memory), 1)
        status = self.store.memory_backend_status()
        self.assertEqual(status["mode"], "semantic-openai-compatible-chroma-http")
        self.assertEqual(status["provider"], "openai-compatible")
        self.assertEqual(status["dimension"], 4)
        self.assertFalse(status["fallback"])
        self.assertEqual(status["indexMetric"], "cosine")
        self.assertEqual(status["hnsw"], {"m": 8, "efConstruction": 64, "efSearch": 32})
        self.assertIn("_v2_", status["collections"]["knowledge"])
        self.assertTrue(any(record["authorization"] == "Bearer test-embed-key"
                            for record in self.embedding_server.requests))
        config = copy.deepcopy(self.external_config())
        config["retrieval"]["knowledge"]["topK"] = 2
        self.store.memory_backend_save(config)
        self.assertEqual(len(self.store.search_knowledge("p1", "出差的发票应该怎么报销", None)), 2)

    def test_dimension_mismatch_in_strict_mode_surfaces_error_not_silent_fallback(self):
        config = self.external_config()
        config["embedding"]["dimensions"] = 5
        self.store.memory_backend_save(config)
        with self.assertRaises(memory_backend.MemoryBackendError) as raised:
            self.store.search_knowledge("p1", "报销发票", None)
        self.assertIn("dimension", str(raised.exception).lower())
        status = self.store.memory_backend_status()
        self.assertTrue(status["fallback"])
        self.assertIn("dimension", status["error"].lower())

    def test_config_roundtrip_redacts_runtime_keys(self):
        config = self.external_config()
        config["embedding"]["apiKey"] = "plain-secret-must-not-persist"
        saved = self.store.memory_backend_save(config)
        self.assertEqual(saved["embedding"]["apiKey"], "")
        raw = self.store.db.execute(
            "SELECT value FROM settings WHERE key = 'ai_memory_backend_settings'"
        ).fetchone()[0]
        self.assertNotIn("plain-secret-must-not-persist", raw)
        self.assertEqual(json.loads(raw)["embedding"]["apiKey"], "")


if __name__ == "__main__":
    unittest.main()
