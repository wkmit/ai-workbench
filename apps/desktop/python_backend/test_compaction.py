"""Basic parity tests for Python context compaction helpers."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import compaction


class CompactionTests(unittest.TestCase):
    def test_policy_and_token_estimates(self):
        policy = compaction.resolve_compaction_policy({"contextWindow": 128000})
        self.assertEqual(policy["maxOutputTokens"], 8192)
        self.assertEqual(policy["headroomTokens"], 65536)
        self.assertEqual(policy["thresholdTokens"], 54272)
        self.assertEqual(policy["retainTokens"], 19169)
        self.assertEqual(policy["summaryMaxTokens"], 4096)
        self.assertEqual(compaction.estimate_text_tokens("abcd"), 1)
        self.assertEqual(compaction.estimate_text_tokens("中文"), 2)
        self.assertTrue(compaction.is_context_overflow_error("maximum context length exceeded"))
        self.assertTrue(compaction.is_context_overflow_error("上下文超出最大长度"))

    def test_prune_tool_message_with_spill(self):
        content = "x" * 7000
        messages = [{"role": "tool", "content": content, "toolCallId": "t1"}]
        short = compaction.prune_tool_messages(messages, 6000)
        self.assertIn("已截断 1000 字符", short[0]["content"])
        spilled = compaction.prune_tool_messages(messages, 6000, lambda _: {"id": "out1", "chars": 7000})
        self.assertTrue(spilled[0]["content"].startswith("【工具输出已落盘"))
        self.assertIn("outputId=out1", spilled[0]["content"])
        self.assertNotIn("…（工具输出过长", spilled[0]["content"])

    def test_compact_conversation_demo_fallback(self):
        messages = [{"role": "user", "content": f"消息 {i} " + "内容" * 50} for i in range(20)]
        policy = compaction.resolve_compaction_policy({"contextWindow": 4096})
        result = compaction.compact_conversation({
            "messages": messages, "policy": policy, "force": True,
            "modelConfig": {"provider": "demo"}
        })
        self.assertTrue(result["changed"])
        self.assertIn("历史对话已自动压缩", result["summary"])
        self.assertTrue(result["keptMessages"])
        self.assertTrue(result["compactedMessages"])

    def test_no_compaction_below_threshold(self):
        policy = compaction.resolve_compaction_policy({"contextWindow": 128000})
        result = compaction.compact_conversation({
            "messages": [{"role": "user", "content": "hi"}], "policy": policy,
            "modelConfig": {"provider": "demo"}
        })
        self.assertFalse(result["changed"])


if __name__ == "__main__":
    unittest.main()
