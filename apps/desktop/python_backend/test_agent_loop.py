"""Tool-loop tests using a scripted model client (no network)."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import agent_loop
import ai_client
import compaction


def response(content="", tool_calls=None, prompt=10, completion=2):
    return {
        "content": content, "toolCalls": tool_calls or [], "finishReason": "stop",
        "usage": {"promptTokens": prompt, "completionTokens": completion, "totalTokens": prompt + completion,
                  "estimatedCost": 0, "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False}
    }


class AgentLoopTests(unittest.TestCase):
    def setUp(self):
        self.original = ai_client.stream_chat_completion

    def tearDown(self):
        ai_client.stream_chat_completion = self.original

    def test_tool_loop_executes_calls_and_returns_final_text(self):
        scripted = iter([
            response("", [{"id": "c1", "name": "echo", "arguments": {"x": 1}}]),
            response("最终回答", [], prompt=20, completion=5),
        ])
        seen = []

        def fake(config, key, messages, tools, opts):
            result = next(scripted)
            if result["content"] and opts.get("onToken"):
                opts["onToken"](result["content"])
            return result

        ai_client.stream_chat_completion = fake
        tokens, seen_tools = [], []
        messages = [{"role": "user", "content": "hi"}]
        result = agent_loop.run_tool_loop(
            {"inputPricePer1M": 0, "outputPricePer1M": 0}, "k", messages, [],
            lambda name, args: seen.append((name, args)) or {"content": "tool-output"},
            {"onToken": tokens.append, "onTool": lambda name, status: seen_tools.append((name, status))}
        )
        self.assertEqual(result["text"], "最终回答")
        self.assertEqual(tokens, ["最终回答"])
        self.assertEqual(seen, [("echo", {"x": 1})])
        self.assertEqual(seen_tools, [("echo", "running"), ("echo", "done")])
        self.assertEqual(result["metrics"]["modelCalls"], 2)
        self.assertEqual(result["metrics"]["toolCalls"], 1)
        self.assertEqual(result["metrics"]["steps"], 3)
        self.assertEqual(result["usage"]["totalTokens"], 37)
        self.assertEqual([m["role"] for m in messages], ["user", "assistant", "tool", "assistant"])
        self.assertEqual(messages[2]["content"], "tool-output")
        self.assertEqual(messages[2]["toolCallId"], "c1")

    def test_max_iterations_and_tool_error_are_bounded(self):
        ai_client.stream_chat_completion = lambda *a, **k: response(
            "", [{"id": "c1", "name": "bad", "arguments": {}}]
        )
        messages = [{"role": "user", "content": "hi"}]
        result = agent_loop.run_tool_loop(
            {}, None, messages, [], lambda name, args: (_ for _ in ()).throw(RuntimeError("boom")),
            {"maxIterations": 2}
        )
        self.assertEqual(result["stoppedReason"], "max_iterations")
        self.assertEqual(result["metrics"]["toolCalls"], 2)
        self.assertEqual(result["metrics"]["modelCalls"], 2)
        self.assertIn("工具执行失败：boom", messages[2]["content"])

    def test_should_stop_cancels_before_model_call(self):
        called = []
        ai_client.stream_chat_completion = lambda *a, **k: called.append(1)
        result = agent_loop.run_tool_loop(
            {}, None, [{"role": "user", "content": "hi"}], [], lambda n, a: "", {"shouldStop": lambda: True}
        )
        self.assertEqual(result["stoppedReason"], "cancelled")
        self.assertEqual(called, [])
        self.assertEqual(result["metrics"]["modelCalls"], 0)

    def test_p0_gate_pauses_and_keeps_batch_results_out_of_messages(self):
        calls = []
        tool_statuses = []
        ai_client.stream_chat_completion = lambda *a, **k: response("", [
            {"id": "c1", "name": "safe", "arguments": {}},
            {"id": "c2", "name": "destructive", "arguments": {"id": "r1"}},
        ])
        messages = [{"role": "user", "content": "hi"}]

        def pause_for(name, args, call_id):
            if name == "destructive":
                return {"kind": "workbench", "name": name, "risk": "P0", "toolCallId": call_id, "args": args}
            return None

        result = agent_loop.run_tool_loop(
            {}, None, messages, [], lambda name, args: calls.append(name) or {"content": "ok"},
            {"pauseFor": pause_for, "onTool": lambda name, status: tool_statuses.append((name, status))}
        )
        self.assertEqual(result["stoppedReason"], "paused")
        self.assertEqual(calls, ["safe"])
        self.assertEqual(result["paused"]["toolOrder"], ["c1", "c2"])
        self.assertEqual(result["paused"]["pendingActions"][0]["name"], "destructive")
        self.assertEqual(len(result["paused"]["completedResults"]), 1)
        self.assertEqual(result["paused"]["completedResults"][0]["toolCallId"], "c1")
        self.assertEqual(messages[-1]["role"], "assistant")
        self.assertFalse(any(message["role"] == "tool" for message in messages))
        self.assertIn(("destructive", "sandbox"), tool_statuses)

    def test_resume_replays_original_tool_boundary_and_commits_safe_transcript(self):
        ai_client.stream_chat_completion = lambda *a, **k: response("", [
            {"id": "c1", "name": "safe", "arguments": {}},
            {"id": "c2", "name": "destructive", "arguments": {"id": "r1"}},
        ])
        messages = [{"role": "user", "content": "hi"}]

        def pause_for(name, args, call_id):
            if name == "destructive":
                return {"kind": "workbench", "name": name, "risk": "P0", "toolCallId": call_id, "args": args}
            return None

        first = agent_loop.run_tool_loop(
            {"provider": "openai"}, "k", messages, [],
            lambda name, args: {"content": "safe-result"},
            {"pauseFor": pause_for, "maxIterations": 1},
        )
        self.assertEqual(first["stoppedReason"], "paused")
        saved_state = {**first["paused"], "messages": messages, "turnId": "turn-1", "mode": "execute",
                       "projectId": "p1", "citations": ["project"], "catalog": {}, "runtimeContextLayers": []}

        resumed_requests = []
        committed = []

        def fake(config, key, sent, tools, opts):
            resumed_requests.append([dict(item) for item in sent])
            return response("已完成", [], prompt=30, completion=5)

        ai_client.stream_chat_completion = fake
        resumed = agent_loop.run_tool_loop(
            {"provider": "openai"}, "k", [], [],
            lambda name, args: (_ for _ in ()).throw(AssertionError("tool must not re-run")),
            {
                "maxIterations": 3,
                "onTranscript": lambda value: committed.append([dict(item) for item in value]),
                "resume": {
                    "state": saved_state,
                    "resolvedResults": [{
                        "toolCallId": "c2", "name": "destructive",
                        "content": '{"ok":true,"status":"done","result":{"deleted":true}}'
                    }],
                },
            },
        )
        self.assertEqual(resumed["text"], "已完成")
        self.assertEqual(resumed["stoppedReason"], "final")
        self.assertEqual(len(resumed_requests), 1)
        sent = resumed_requests[0]
        self.assertEqual([m["role"] for m in sent], ["user", "assistant", "tool", "tool"])
        self.assertEqual(sent[-2], {"role": "tool", "toolCallId": "c1", "content": "safe-result"})
        self.assertEqual(sent[-1]["toolCallId"], "c2")
        self.assertIn("deleted", sent[-1]["content"])
        self.assertEqual(committed[0], sent)
        self.assertEqual(committed[-1][-1], {"role": "assistant", "content": "已完成"})
        self.assertEqual(resumed["metrics"]["toolCalls"], 1)
        self.assertEqual(resumed["metrics"]["modelCalls"], 2)
        self.assertEqual(resumed["usage"]["totalTokens"], 12 + 35)

    def test_resume_rejects_unresolved_tool_batch(self):
        with self.assertRaisesRegex(ValueError, "未处理"):
            agent_loop.run_tool_loop(
                {}, None, [], [], lambda n, a: "", {
                    "resume": {"state": {"messages": [], "toolOrder": ["c1"], "completedResults": []},
                               "resolvedResults": []}
                }
            )

    def test_max_iteration_budget_carries_across_resume(self):
        called = []
        ai_client.stream_chat_completion = lambda *a, **k: called.append(1)
        messages = [{"role": "user", "content": "hi"}]
        result = agent_loop.run_tool_loop(
            {}, None, messages, [], lambda n, a: "", {
                "maxIterations": 1,
                "resume": {
                    "state": {
                        "messages": [{"role": "user", "content": "hi"},
                                     {"role": "assistant", "content": "", "toolCalls": [
                                         {"id": "c1", "name": "x", "arguments": {}}
                                     ]}],
                        "toolOrder": ["c1"], "completedResults": [],
                        "iterations": 1, "executedToolCalls": 0,
                        "usage": {"promptTokens": 1, "completionTokens": 1, "totalTokens": 2,
                                  "estimatedCost": 0, "cachedPromptTokens": 0, "cacheWriteTokens": 0,
                                  "cacheReported": False, "contextTokens": 1},
                    },
                    "resolvedResults": [{"toolCallId": "c1", "name": "x", "content": "ok"}],
                },
            }
        )
        self.assertEqual(called, [])
        self.assertEqual(result["stoppedReason"], "max_iterations")
        self.assertIn("单轮安全上限", result["text"])
        self.assertEqual(result["metrics"]["modelCalls"], 1)

    def test_compaction_and_per_request_usage_are_connected(self):
        original_chat = ai_client.chat_completion
        compaction_calls = []
        stream_calls = []
        records = []
        archives = []
        transcripts = []

        def fake_chat(config, key, sent, tools, opts):
            compaction_calls.append({"messages": sent, "tools": tools, "options": opts})
            return {"content": "压缩摘要：保留关键结论", "usage": {
                "promptTokens": 100, "completionTokens": 20, "totalTokens": 120,
                "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": False,
            }}

        def fake_stream(config, key, sent, tools, opts):
            stream_calls.append({"messages": [dict(item) for item in sent], "tools": tools})
            opts["onToken"]("压缩后回答")
            return response("压缩后回答", [], prompt=30, completion=10)

        ai_client.chat_completion = fake_chat
        ai_client.stream_chat_completion = fake_stream
        try:
            messages = [{"role": "system", "content": "sys"}]
            for index in range(30):
                messages.append({"role": "user" if index % 2 == 0 else "assistant",
                                 "content": f"历史 {index} " + "内容" * 100})
            messages.append({"role": "user", "content": "最后的新问题"})
            config = {"provider": "openai", "model": "m", "contextWindow": 4096,
                      "inputPricePer1M": 2, "outputPricePer1M": 4}
            result = agent_loop.run_tool_loop(
                config, "k", messages, [{"name": "read", "description": "d", "parameters": {"type": "object"}}],
                lambda n, a: "", {
                    "onModelRequest": records.append,
                    "onTranscriptArchive": archives.append,
                    "onTranscript": transcripts.append,
                    "maxIterations": 2,
                },
            )
        finally:
            ai_client.chat_completion = original_chat
        self.assertEqual(result["text"], "压缩后回答")
        self.assertEqual(len(compaction_calls), 1)
        self.assertEqual(len(stream_calls), 1)
        self.assertTrue(stream_calls[0]["messages"][1]["content"].startswith(compaction.COMPACTION_PREAMBLE))
        self.assertIn("压缩摘要：保留关键结论", stream_calls[0]["messages"][1]["content"])
        self.assertTrue(any(message["content"] == "最后的新问题" for message in stream_calls[0]["messages"]))
        self.assertEqual(archives[0]["reason"], "compaction-threshold")
        self.assertEqual(len(archives[0]["messages"]), 32)
        self.assertEqual([record["kind"] for record in records], ["compaction", "conversation"])
        self.assertTrue(records[0]["compacted"])
        self.assertTrue(records[1]["compacted"])
        self.assertEqual(records[1]["promptTokens"], 30)
        self.assertEqual(records[1]["stepIndex"], 1)
        self.assertEqual(result["usage"]["totalTokens"], 160)
        self.assertEqual(result["usage"]["promptTokens"], 130)
        self.assertEqual(result["usage"]["contextTokens"], 30)
        self.assertEqual(transcripts[-1][1]["content"][:40], compaction.COMPACTION_PREAMBLE[:40])
        self.assertEqual(transcripts[-1][-1]["content"], "压缩后回答")
        self.assertNotIn("历史 3", transcripts[-1][1]["content"])


if __name__ == "__main__":
    unittest.main()
