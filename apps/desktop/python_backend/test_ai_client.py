"""HTTP-level tests for the stdlib OpenAI-compatible Python client."""
import json
import pathlib
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import ai_client


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        if not body.get("stream"):
            payload = {
                "choices": [{"message": {"content": "  非流式回复  "}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}
            }
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        chunks = [
            {"choices": [{"delta": {"content": "你"}}]},
            {"choices": [{"delta": {"content": "好", "tool_calls": [
                {"index": 0, "id": "call_1", "function": {"name": "echo", "arguments": "{\"a\":"}}
            ]}}]},
            {"choices": [{"delta": {"tool_calls": [
                {"index": 0, "function": {"arguments": "1}"}}
            ]}, "finish_reason": "tool_calls"}],
             "usage": {"prompt_tokens": 10, "completion_tokens": 3, "total_tokens": 13, "prompt_cache_hit_tokens": 4}}
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk in chunks:
            self.wfile.write(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self.wfile.flush()
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


class AIClientTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}/v1"
        cls.config = {"provider": "openai", "model": "test-model", "baseUrl": cls.base_url,
                      "inputPricePer1M": 2, "cacheHitInputPricePer1M": 1, "outputPricePer1M": 4}

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_stream_accumulates_tokens_tool_calls_and_usage(self):
        tokens = []
        result = ai_client.stream_chat_completion(
            self.config, "secret", [{"role": "user", "content": "hi"}],
            [{"name": "echo", "description": "d", "parameters": {"type": "object"}}],
            {"onToken": tokens.append}
        )
        self.assertEqual("".join(tokens), "你好")
        self.assertEqual(result["content"], "你好")
        self.assertEqual(result["finishReason"], "tool_calls")
        self.assertEqual(result["toolCalls"], [{"id": "call_1", "name": "echo", "arguments": {"a": 1}}])
        self.assertEqual(result["usage"]["promptTokens"], 10)
        self.assertEqual(result["usage"]["cachedPromptTokens"], 4)
        self.assertTrue(result["usage"]["cacheReported"])
        self.assertAlmostEqual(ai_client.estimate_usage_cost(result["usage"], self.config), 0.000028, places=9)

    def test_non_stream_completion_trims_content(self):
        result = ai_client.chat_completion(
            self.config, "secret", [{"role": "user", "content": "hi"}], []
        )
        self.assertEqual(result["content"], "非流式回复")
        self.assertEqual(result["toolCalls"], [])
        self.assertEqual(result["usage"]["totalTokens"], 7)

    def test_stream_cancellation_between_chunks(self):
        tokens = []
        with self.assertRaises(ai_client.RequestCancelled):
            ai_client.stream_chat_completion(
                self.config, "secret", [{"role": "user", "content": "hi"}], [],
                {"onToken": tokens.append, "shouldStop": lambda: len(tokens) > 0}
            )
        self.assertEqual(tokens, ["你"])


if __name__ == "__main__":
    unittest.main()
