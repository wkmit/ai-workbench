"""Offline regression tests for the stdlib retrieval fallback (python -B -m unittest)."""
import importlib.util
import json
import pathlib
import sqlite3
import unittest

SCRIPT = pathlib.Path(__file__).with_name("sidecar.py")
spec = importlib.util.spec_from_file_location("sidecar", SCRIPT)
sidecar = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sidecar)


def create_store() -> "sidecar.Store":
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript("""
      CREATE TABLE documents(id TEXT, project_id TEXT, title TEXT, content TEXT, enabled INT);
      CREATE TABLE knowledge_chunks(id TEXT, project_id TEXT, document_id TEXT, chunk_index INT,
                                    content TEXT, embedding_json TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE memory_items(id TEXT, project_id TEXT, layer TEXT, kind TEXT, title TEXT, content TEXT,
        business_unit_id TEXT, version_id TEXT, source_kind TEXT, source_id TEXT, confidence REAL,
        status TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE projects(id TEXT, name TEXT, short_name TEXT, summary TEXT, stage TEXT,
                            progress INT, color TEXT, current_version_id TEXT, created_at TEXT, updated_at TEXT);
    """)
    return sidecar.Store(conn)


class SidecarRetrievalTests(unittest.TestCase):
    def test_embedding_is_384_dim_and_includes_cjk_trigrams(self):
        vector = sidecar.embed("审计导出审批水印")
        self.assertEqual(len(vector), 384)
        self.assertIn("审计导", sidecar.tokens("审计导出"))
        self.assertAlmostEqual(sum(v * v for v in vector), 1.0, places=3)

    def test_reindex_and_fts_hybrid_search(self):
        store = create_store()
        store.db.execute("INSERT INTO documents VALUES (?,?,?,?,1)",
                         ("d1", "p1", "审计制度", "审计导出需要审批和水印。" * 60))
        store.db.execute("INSERT INTO documents VALUES (?,?,?,?,1)",
                         ("d2", "p1", "食堂制度", "食堂菜单与午餐安排。"))
        status = store.reindex_knowledge("p1")
        self.assertEqual(status["documentCount"], 2)
        self.assertGreater(status["chunkCount"], 0)
        hits = store.search_knowledge("p1", "审计导出审批水印", 4)
        self.assertTrue(hits)
        self.assertEqual(hits[0]["documentId"], "d1")
        self.assertGreater(hits[0]["score"], 0.3)
        # FTS rows were built in the same sync pass.
        fts = store.db.execute("SELECT COUNT(*) FROM py_retrieval_fts").fetchone()[0]
        self.assertEqual(fts, status["chunkCount"])
        # Deleting a source document means the derived entry is removed on next sync.
        store.db.execute("DELETE FROM documents WHERE id = 'd2'")
        store.reindex_knowledge("p1")
        self.assertEqual(store.knowledge_status("p1")["documentCount"], 1)
        self.assertNotIn("d2", {h["documentId"] for h in store.search_knowledge("p1", "午餐菜单", 6)})

    def test_memory_retrieval_is_ranked_and_layer_filtered(self):
        store = create_store()
        rows = [
            ("m1", "project", None, "s1", "审计制度", "审计导出需要审批和水印。", 1.0),
            ("m2", "project", None, "s1", "食堂安排", "食堂菜单与午餐。", 1.0),
            ("m3", "version", "v1", "s1", "当前版本", "本版本交付审计水印导出。", 1.0),
            ("m4", "version", "v2", "s1", "未来版本", "下一版本事项。", 1.0),
            ("m5", "session", None, "s1", "本会话", "这次会话在讨论审计导出审批。", 1.0),
            ("m6", "session", None, "s2", "别的会话", "审计导出审批其他会话。", 1.0),
        ]
        for mid, layer, version_id, source_id, title, content, confidence in rows:
            store.db.execute(
                "INSERT INTO memory_items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (mid, "p1", layer, layer + "_item", title, content, "", version_id, "auto", source_id,
                 confidence, "active", "", "2025-01-01")
            )
        result = store.retrieve_memory("p1", "s1", "v1", "审计导出审批水印")["layers"]
        self.assertEqual(result["project"][0]["id"], "m1")
        self.assertEqual(result["project"][1]["id"], "m2")
        self.assertEqual([i["id"] for i in result["version"]], ["m3"])
        self.assertEqual([i["id"] for i in result["session"]], ["m5"])
        # derived vector and FTS entries were created for all six active memories
        self.assertEqual(store.db.execute("SELECT COUNT(*) FROM py_retrieval_vectors WHERE kind='memory'").fetchone()[0], 6)

    def test_projects_list_shape(self):
        store = create_store()
        store.db.execute("INSERT INTO projects VALUES ('p1','项目A','A','摘要','开发中',30,'#fff','v1','2025-01-01','2025-01-01')")
        self.assertEqual(store.projects_list()[0]["short"], "A")
        self.assertEqual(store.projects_list()[0]["currentVersionId"], "v1")


if __name__ == "__main__":
    unittest.main()
