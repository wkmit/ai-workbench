"""Store-level Agent loop/RPC integration tests with a scripted model."""
import pathlib
import sqlite3
import sys
import threading
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import ai_client
import sidecar


class AgentRpcTests(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript("""
          CREATE TABLE projects(id TEXT, name TEXT, short_name TEXT, summary TEXT, stage TEXT,
                                progress INT, color TEXT, current_version_id TEXT, created_at TEXT, updated_at TEXT);
          CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
        """)
        self.conn.execute("INSERT INTO projects VALUES ('p1','示例','','','',7,'','', '', '')")
        self.store = sidecar.Store(self.conn)
        self.events = []
        self.store.on_event = lambda event, payload: self.events.append((event, payload))
        self.original = ai_client.stream_chat_completion

    def tearDown(self):
        ai_client.stream_chat_completion = self.original
        self.conn.close()

    def test_read_only_loop_executes_python_tool_and_emits_events(self):
        scripted = iter([
            {"content": "", "toolCalls": [{"id": "c1", "name": "workbench_list_projects", "arguments": {}}],
             "usage": {"promptTokens": 1, "completionTokens": 1, "totalTokens": 2, "estimatedCost": 0,
                       "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}},
            {"content": "列出完成", "toolCalls": [],
             "usage": {"promptTokens": 2, "completionTokens": 1, "totalTokens": 3, "estimatedCost": 0,
                       "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}},
        ])
        seen_tools = []

        def fake(config, key, messages, tools, opts):
            seen_tools.append([item["name"] for item in tools])
            response = next(scripted)
            if response["content"]:
                opts["onToken"](response["content"])
            return response

        ai_client.stream_chat_completion = fake
        response = self.store.agent_run_loop({
            "config": {"provider": "demo", "model": "demo"}, "apiKey": None,
            "messages": [{"role": "user", "content": "列出项目"}], "turnId": "t1"
        })
        self.assertEqual(response["result"]["text"], "列出完成")
        self.assertEqual(response["result"]["toolResults"][0]["name"], "workbench_list_projects")
        self.assertIn("示例", response["result"]["toolResults"][0]["content"])
        self.assertEqual(response["result"]["metrics"]["toolCalls"], 1)
        self.assertNotIn("workbench_create_project", seen_tools[0])
        self.assertIn("workbench_list_projects", seen_tools[0])
        names = [event for event, _ in self.events]
        self.assertIn("agent:tool", names)
        self.assertIn("agent:token", names)
        tool_events = [payload for event, payload in self.events if event == "agent:tool"]
        self.assertTrue(any(payload["status"] == "done" and payload["turnId"] == "t1" for payload in tool_events))

    def test_context_loop_assembles_system_layers_and_user_message(self):
        calls = []
        tool_names = []

        def fake(config, key, messages, tools, opts):
            calls.append([dict(message) for message in messages])
            tool_names.append([tool["name"] for tool in tools])
            opts["onToken"]("Plan OK")
            return {"content": "Plan OK", "toolCalls": [],
                    "usage": {"promptTokens": 1, "completionTokens": 1, "totalTokens": 2,
                              "estimatedCost": 0, "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}}

        ai_client.stream_chat_completion = fake
        response = self.store.agent_run_context({
            "config": {"provider": "demo", "model": "demo"},
            "state": {"mode": "plan", "projectName": "P", "projectStage": "S", "projectSummary": "Sum", "input": "hello"},
            "runtime": {"skills": [], "memoryLayers": {}, "knowledge": []},
            "sessionId": "s1", "turnId": "t2"
        })
        self.assertEqual(response["result"]["text"], "Plan OK")
        sent = calls[0]
        self.assertEqual(sent[0]["role"], "system")
        self.assertEqual(sent[-1], {"role": "user", "content": "hello"})
        self.assertTrue(any(message.get("transcriptLayer") == "mode" for message in sent))
        self.assertTrue(any(message.get("transcriptLayer") == "project" for message in sent))
        self.assertNotIn("workbench_create_project", tool_names[0])

    def test_cancel_event_stops_before_tool_execution(self):
        event = threading.Event()
        self.store.cancel_event = event

        def fake(config, key, messages, tools, opts):
            event.set()
            return {"content": "", "toolCalls": [{"id": "c1", "name": "workbench_list_projects", "arguments": {}}],
                    "usage": {"promptTokens": 1, "completionTokens": 1, "totalTokens": 2,
                              "estimatedCost": 0, "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}}

        ai_client.stream_chat_completion = fake
        result = self.store.agent_run_loop({
            "config": {}, "messages": [{"role": "user", "content": "hi"}],
            "sessionId": "s1", "turnId": "t1"
        })
        self.assertEqual(result["result"]["stoppedReason"], "cancelled")
        self.assertEqual(result["result"]["metrics"]["toolCalls"], 0)
        self.assertEqual(result["result"]["toolResults"], [])

    def test_tool_not_in_frozen_catalog_is_rejected(self):
        scripted = iter([
            {"content": "", "toolCalls": [{"id": "c1", "name": "workbench_delete_requirement",
                                           "arguments": {"id": "r1"}}],
             "usage": {"promptTokens": 1, "completionTokens": 1, "totalTokens": 2, "estimatedCost": 0,
                       "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}},
            {"content": "已拒绝", "toolCalls": [],
             "usage": {"promptTokens": 1, "completionTokens": 1, "totalTokens": 2, "estimatedCost": 0,
                       "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}},
        ])
        ai_client.stream_chat_completion = lambda *a, **k: next(scripted)
        result = self.store.agent_run_context({
            "config": {}, "sessionId": "s1", "turnId": "t3",
            "state": {"mode": "qa", "input": "x", "projectName": "P", "projectStage": "S", "projectSummary": ""},
            "runtime": {"skills": [], "memoryLayers": {}, "knowledge": []}
        })
        self.assertEqual(result["result"]["toolResults"][0]["name"], "workbench_delete_requirement")
        self.assertIn("工具不在本轮冻结目录中", result["result"]["toolResults"][0]["content"])
        self.assertEqual(result["result"]["text"], "已拒绝")

    def test_p0_tool_with_allow_write_returns_paused_payload(self):
        ai_client.stream_chat_completion = lambda *a, **k: {
            "content": "", "toolCalls": [{"id": "c1", "name": "workbench_delete_requirement",
                                           "arguments": {"id": "r1"}}],
            "usage": {"promptTokens": 1, "completionTokens": 1, "totalTokens": 2, "estimatedCost": 0,
                      "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}
        }
        result = self.store.agent_run_loop({
            "config": {}, "messages": [{"role": "user", "content": "delete"}],
            "allowWrite": True, "sessionId": "s1", "turnId": "t4"
        })
        self.assertEqual(result["result"]["stoppedReason"], "paused")
        paused = result["result"]["paused"]
        self.assertEqual(paused["pendingActions"][0]["toolCallId"], "c1")
        self.assertEqual(paused["pendingActions"][0]["risk"], "P0")
        self.assertEqual(paused["toolOrder"], ["c1"])
        self.assertEqual(paused["completedResults"], [])
        self.assertEqual(result["result"]["metrics"]["toolCalls"], 0)

    def test_context_pause_returns_resume_shape(self):
        ai_client.stream_chat_completion = lambda *a, **k: {
            "content": "", "toolCalls": [{"id": "c1", "name": "workbench_delete_requirement",
                                           "arguments": {"id": "r1"}}],
            "usage": {"promptTokens": 1, "completionTokens": 1, "totalTokens": 2, "estimatedCost": 0,
                      "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}
        }
        result = self.store.agent_run_context({
            "config": {}, "sessionId": "s1", "turnId": "t5", "allowWrite": True,
            "state": {"mode": "execute", "input": "delete", "projectId": "p1",
                      "projectName": "P", "projectStage": "S", "projectSummary": "Sum"},
            "runtime": {"skills": [], "memoryLayers": {}, "knowledge": []}
        })
        paused = result["pausedState"]
        self.assertEqual(paused["turnId"], "t5")
        self.assertEqual(paused["mode"], "execute")
        self.assertEqual(paused["projectId"], "p1")
        self.assertEqual(paused["toolOrder"], ["c1"])
        self.assertEqual(len(paused["messages"]), len(result["result"]["messages"]))
        self.assertIn("definitions", paused["catalog"])
        self.assertEqual(len(paused["runtimeContextLayers"]), 9)
        self.assertEqual(result["pendingActions"][0]["toolCallId"], "c1")


if __name__ == "__main__":
    unittest.main()
