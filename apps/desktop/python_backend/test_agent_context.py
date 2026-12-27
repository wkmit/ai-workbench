"""Parity-oriented tests for Python Agent context builders."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import agent_context


class AgentContextTests(unittest.TestCase):
    def test_system_and_context_layers(self):
        state = {"mode": "qa", "projectName": "P", "projectStage": "S", "projectSummary": "Sum",
                 "input": "hello", "flowText": "", "versionText": "v1", "requirementText": ""}
        runtime = {
            "skills": [{"name": "S1", "instructions": "Do X", "enabled": True},
                       {"name": "S2", "instructions": "No", "enabled": False}],
            "memoryLayers": {"settings": "SET", "project": "PM", "version": "VM",
                             "session": "任务\n最近用户输入：x"},
            "knowledge": [{"documentTitle": "Doc", "chunkIndex": 0, "score": 0.9, "content": "hello"}]
        }
        prompt = agent_context.build_system_prompt(state, runtime)
        self.assertIn("问答助手", prompt)
        self.assertIn("### S1", prompt)
        self.assertNotIn("### S2", prompt)
        self.assertIn("SET", prompt)
        layers = agent_context.build_runtime_context_layers(state, runtime)
        self.assertEqual([item["key"] for item in layers],
                         ["mode", "settings", "skills", "project", "version", "requirement", "memory", "session", "query"])
        self.assertEqual(next(item["content"] for item in layers if item["key"] == "session"), "任务")
        self.assertIn("[1] Doc · 片段 1（相似度 0.900）", next(item["content"] for item in layers if item["key"] == "query"))

    def test_append_only_messages_put_query_after_user_and_skip_unchanged(self):
        state = {"mode": "plan", "projectName": "P", "projectStage": "S", "projectSummary": "Sum",
                 "input": "hello", "flowText": ""}
        runtime = {"skills": [], "memoryLayers": {}, "knowledge": []}
        messages = agent_context.initial_append_only_messages(state, runtime, "hello")
        self.assertEqual(messages[0]["role"], "system")
        self.assertEqual(messages[-1]["content"], "hello")
        layers = agent_context.build_runtime_context_layers(state, runtime)
        second = agent_context.append_context_updates(messages, layers)
        self.assertEqual(len(second), len(messages))
        state2 = dict(state, mode="execute")
        changed = agent_context.append_context_updates(second, agent_context.build_runtime_context_layers(state2, runtime))
        self.assertGreater(len(changed), len(second))


if __name__ == "__main__":
    unittest.main()
