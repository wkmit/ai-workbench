"""Semantic-path regression test. Requires the optional venv deps (chromadb + fastembed) and the local model.

Run with: .venv\\Scripts\\python.exe -B test_semantic.py
"""
import importlib.util
import json
import os
import pathlib
import shutil
import sqlite3
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).with_name("sidecar.py")
spec = importlib.util.spec_from_file_location("sidecar", SCRIPT)
sidecar = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sidecar)

HAS_DEPS = importlib.util.find_spec("chromadb") is not None and importlib.util.find_spec("fastembed") is not None


@unittest.skipUnless(HAS_DEPS, "chromadb/fastembed not installed; install requirements.txt in .venv")
class SemanticRetrievalTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="wb-semantic-")
        workbench = pathlib.Path(self.root) / ".workbench"
        workbench.mkdir(parents=True)
        self.db = str(workbench / "workbench.db")
        conn = sqlite3.connect(self.db)
        conn.row_factory = sqlite3.Row
        conn.executescript("""
          CREATE TABLE documents(id TEXT, project_id TEXT, title TEXT, content TEXT, enabled INT);
          CREATE TABLE knowledge_chunks(id TEXT, project_id TEXT, document_id TEXT, chunk_index INT,
                                        content TEXT, embedding_json TEXT, created_at TEXT, updated_at TEXT);
          CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE memory_items(id TEXT, project_id TEXT, layer TEXT, kind TEXT, title TEXT, content TEXT,
            business_unit_id TEXT, version_id TEXT, source_kind TEXT, source_id TEXT, confidence REAL,
            status TEXT, created_at TEXT, updated_at TEXT);
        """)
        conn.execute("INSERT INTO documents VALUES ('d1','p1','费用报销制度','员工差旅费用报销需要提交发票并经部门负责人审批。',1)")
        conn.execute("INSERT INTO documents VALUES ('d2','p1','员工午餐指南','公司食堂每天中午供应套餐。',1)")
        conn.execute("INSERT INTO memory_items VALUES ('m1','p1','project','overview','项目概要','当前项目是差旅报销审批系统，包含发票校验。','',NULL,'auto','x',1,'active','','2025-01-01')")
        conn.execute("INSERT INTO memory_items VALUES ('m2','p1','project','overview','无关记忆','食堂午餐安排。','',NULL,'auto','x',1,'active','','2025-01-01')")
        conn.commit()
        conn.close()
        self.store = sidecar.Store(self.db)

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_chinese_semantic_knowledge_and_memory_ranking(self):
        status = self.store.reindex_knowledge("p1")
        self.assertEqual(status["documentCount"], 2)
        hits = self.store.search_knowledge("p1", "出差吃饭的发票怎么报", 4)
        self.assertTrue(hits)
        self.assertEqual(hits[0]["documentId"], "d1")
        memory = self.store.retrieve_memory("p1", "s1", None, "差旅报销发票")["layers"]["project"]
        self.assertEqual(memory[0]["id"], "m1")
        self.assertGreater(memory[0]["score"], memory[1]["score"])
        bundle = self.store._semantic()
        self.assertIsNotNone(bundle)
        vector = next(bundle[0].embed(["测试维度"]))
        self.assertEqual(len(vector), 512)


if __name__ == "__main__":
    unittest.main()
