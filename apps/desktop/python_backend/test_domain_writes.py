"""In-memory smoke tests for Python-owned write methods (stdlib only)."""
import importlib.util
import pathlib
import sqlite3
import unittest

SCRIPT = pathlib.Path(__file__).with_name("sidecar.py")
spec = importlib.util.spec_from_file_location("sidecar_writes", SCRIPT)
sidecar = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sidecar)

SCHEMA = """
CREATE TABLE projects(id TEXT PRIMARY KEY);
CREATE TABLE board_cards(id TEXT, project_id TEXT, column_id TEXT, title TEXT, tag TEXT, owner TEXT, note TEXT, position INT);
CREATE TABLE project_environments(id TEXT, project_id TEXT, name TEXT, kind TEXT, base_url TEXT, is_current INT, created_at TEXT, updated_at TEXT);
CREATE TABLE vault_entries(id TEXT, project_id TEXT, environment_id TEXT, site TEXT, url TEXT, username TEXT, password_encrypted TEXT, note TEXT, strength TEXT, password_updated_at TEXT, allow_reveal INT, allow_copy INT, allow_auto_fill INT, allowed_domains_json TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE vault_audit(id TEXT, project_id TEXT, entry_id TEXT, action TEXT, detail TEXT, created_at TEXT);
CREATE TABLE skills(id TEXT, project_id TEXT, name TEXT, description TEXT, instructions TEXT, enabled INT, created_at TEXT, updated_at TEXT);
CREATE TABLE workflows(id TEXT, project_id TEXT, name TEXT, description TEXT, steps_json TEXT, enabled INT, trigger_type TEXT, trigger_time TEXT, last_run_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE capability_versions(id TEXT, project_id TEXT, entity_type TEXT, entity_id TEXT, version_no INT, payload_json TEXT, source TEXT, created_at TEXT);
"""


class DomainWriteTests(unittest.TestCase):
    def setUp(self):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.executescript(SCHEMA)
        conn.execute("INSERT INTO projects VALUES ('p1')")
        self.store = sidecar.Store(conn)

    def test_board_create_update_and_move(self):
        board = self.store.create_board_card(
            "p1", {"columnId": "clarify", "title": "a", "tag": "", "owner": "", "note": ""}
        )
        card_id = board[0]["cards"][0]["id"]
        self.assertEqual(board[0]["cards"][0]["tag"], "主题")
        board = self.store.update_board_card(card_id, {"title": "b"})
        self.assertEqual(board[0]["cards"][0]["title"], "b")
        board = self.store.move_board_card(card_id, "review", 0)
        self.assertEqual(board[2]["cards"][0]["title"], "b")

    def test_environment_create_update_delete(self):
        env = self.store.create_environment("p1", {"name": "e", "kind": "", "baseUrl": ""})
        self.assertTrue(env["isCurrent"])
        self.assertEqual(env["kind"], "本地")
        env = self.store.update_environment(env["id"], {"name": "e2", "isCurrent": True})
        self.assertEqual(env["name"], "e2")
        self.store.delete_environment(env["id"])

    def test_skill_and_workflow_versions(self):
        skill = self.store.create_skill("p1", {"name": "s", "description": "d", "instructions": "i"})
        self.assertTrue(skill["enabled"])
        skill = self.store.update_skill(skill["id"], {"enabled": False})
        self.assertFalse(skill["enabled"])
        versions = self.store.capability_versions_list("p1", "skill", skill["id"])
        self.assertEqual(len(versions), 2)
        workflow = self.store.create_workflow("p1", {"name": "w", "description": "d", "steps": ["a", " "]})
        self.assertEqual(len(workflow["steps"]), 1)
        revision = self.store.capability_versions_list("p1", "workflow", workflow["id"])[0]["id"]
        restored = self.store.restore_capability_version(revision)
        self.assertEqual(restored["type"], "workflow")
        self.store.delete_skill(skill["id"])
        self.store.delete_workflow(workflow["id"])


if __name__ == "__main__":
    unittest.main()
