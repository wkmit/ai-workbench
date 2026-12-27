"""Tests for the stdlib-only MCP stdio, Streamable HTTP, and legacy HTTP+SSE manager.

The happy paths run against the real @modelcontextprotocol/sdk fixture used by
the TypeScript manager tests and an in-process ThreadingHTTPServer.  Small
inline stdlib stdio servers cover JSON-RPC failures and timeout messages.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import pathlib
import queue
import shutil
import sys
import textwrap
import threading
import time
import unittest
from unittest import mock


BACKEND_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(BACKEND_DIR))
import mcp_client
from mcp_client import McpManager, McpToolError, McpUnsupportedTransportError


NODE = shutil.which("node") or shutil.which("node.exe")
FIXTURE = (
    BACKEND_DIR.parent / "src" / "main" / "__tests__" / "fixtures" / "testMcpServer.mjs"
)

FAKE_SERVER = textwrap.dedent(
    """
    import json
    import sys
    import time

    mode = sys.argv[1] if len(sys.argv) > 1 else ""

    def send(message):
        data = json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\\n"
        sys.stdout.buffer.write(data.encode("utf-8"))
        sys.stdout.buffer.flush()

    for raw in sys.stdin.buffer:
        if not raw.strip():
            continue
        request = json.loads(raw.decode("utf-8"))
        method = request.get("method")
        request_id = request.get("id")
        if request_id is None:
            continue
        if method == "initialize":
            if mode == "delay-init":
                time.sleep(0.5)
            params = request.get("params") or {}
            send({
                "jsonrpc": "2.0", "id": request_id,
                "result": {
                    "protocolVersion": params.get("protocolVersion"),
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "fake-mcp", "version": "1.0.0"},
                },
            })
        elif method == "tools/list":
            if mode == "delay-list":
                time.sleep(0.5)
            send({
                "jsonrpc": "2.0", "id": request_id,
                "result": {"tools": [
                    {
                        "name": "fail", "description": "Always fails",
                        "inputSchema": {"type": "object", "properties": {}},
                        "annotations": {"readOnlyHint": False},
                    },
                    {
                        "name": "slow", "description": "Responds late",
                        "inputSchema": {"type": "object", "properties": {}},
                        "annotations": {"readOnlyHint": True},
                    },
                ]},
            })
        elif method == "tools/call":
            name = (request.get("params") or {}).get("name")
            if name == "fail":
                send({
                    "jsonrpc": "2.0", "id": request_id,
                    "error": {"code": -32000, "message": "fake failure"},
                })
            elif name == "slow":
                time.sleep(1.2)
                send({
                    "jsonrpc": "2.0", "id": request_id,
                    "result": {"content": [{"type": "text", "text": "late"}]},
                })
    """
).strip()


def fixture_server(server_id: str = "fixture-mcp", **overrides):
    config = {
        "id": server_id,
        "projectId": "project-test",
        "name": "Test MCP",
        "transport": "stdio",
        "command": NODE,
        "args": [str(FIXTURE)],
        "env": {"MCP_TEST_EXTENDED": "0"},
        "allowedTools": [],
        "enabled": True,
        "updatedAt": "",
    }
    config.update(overrides)
    return config


def fake_server(server_id: str = "fake-mcp", mode: str = "", **overrides):
    config = {
        "id": server_id,
        "name": "Fake MCP",
        "transport": "stdio",
        "command": sys.executable,
        "args": ["-B", "-u", "-c", FAKE_SERVER, mode],
        "env": {},
        "allowedTools": [],
        "enabled": True,
    }
    config.update(overrides)
    return config


def http_server(url: str, server_id: str = "http-mcp", **overrides):
    config = {
        "id": server_id,
        "projectId": "project-http",
        "name": "HTTP MCP",
        "transport": "http",
        "command": url,
        "args": [],
        "env": {},
        "allowedTools": [],
        "enabled": True,
        "updatedAt": "",
    }
    config.update(overrides)
    return config


def sse_server(url: str, server_id: str = "legacy-sse", **overrides):
    config = {
        "id": server_id,
        "projectId": "project-sse",
        "name": "Legacy SSE MCP",
        "transport": "sse",
        "command": url,
        "args": [],
        "env": {},
        "allowedTools": [],
        "enabled": True,
        "updatedAt": "",
    }
    config.update(overrides)
    return config


class MockMcpHttpServer:
    """In-process Streamable HTTP MCP endpoint for transport contract tests."""

    def __init__(
        self,
        mode: str = "json",
        negotiated_version: str = "2025-03-26",
        session_id: str = "mock-session-7f3a9c",
        reject_initialize_status=None,
        delay_methods=None,
    ):
        if mode not in ("json", "sse"):
            raise ValueError("mode must be json or sse")
        self.mode = mode
        self.negotiated_version = negotiated_version
        self.session_id = session_id
        self.reject_initialize_status = reject_initialize_status
        self.delay_methods = dict(delay_methods or {})
        self.requests = []
        self._lock = threading.Lock()
        owner = self
        self._tools = [
            {
                "name": "echo",
                "description": "Echo text over HTTP",
                "inputSchema": {
                    "type": "object",
                    "properties": {"text": {"type": "string"}},
                    "required": ["text"],
                },
                "annotations": {"readOnlyHint": True},
            },
            {
                "name": "mutate",
                "description": "Mutate text over HTTP",
                "inputSchema": {
                    "type": "object",
                    "properties": {"text": {"type": "string"}},
                    "required": ["text"],
                },
                "annotations": {"readOnlyHint": False},
            },
            {
                "name": "fail",
                "description": "Return a JSON-RPC error",
                "inputSchema": {"type": "object", "properties": {}},
                "annotations": {"readOnlyHint": False},
            },
        ]

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format, *args):
                return None

            def _send_json_error(self, status, message):
                body = json.dumps({"error": message}, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def _write_response(self, entry, response, extra_headers=None):
                extra_headers = extra_headers or {}
                if owner.mode == "json":
                    body = json.dumps(
                        response, ensure_ascii=False, separators=(",", ":")
                    ).encode("utf-8")
                    entry["status"] = 200
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    for name, value in extra_headers.items():
                        self.send_header(name, value)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    try:
                        self.wfile.write(body)
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    return

                # Exercise comments, an unrelated progress notification, SSE
                # id fields, and a pretty-printed JSON response across multiple
                # data: lines before the matching final response.
                pretty = json.dumps(response, ensure_ascii=False, indent=2)
                lines = [
                    ": mock heartbeat",
                    "",
                    "event: message",
                    "id: progress-1",
                    'data: {"jsonrpc":"2.0","method":"notifications/message",'
                    '"params":{"level":"info","data":"mock progress"}}',
                    "",
                    "event: message",
                ]
                lines.extend("data: " + line for line in pretty.splitlines())
                lines.append("")
                body = ("\n".join(lines) + "\n").encode("utf-8")
                entry["status"] = 200
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                for name, value in extra_headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or "0"))
                headers = {key.lower(): value for key, value in self.headers.items()}
                try:
                    message = json.loads(raw.decode("utf-8"))
                except Exception:
                    entry = {
                        "httpMethod": "POST",
                        "path": self.path,
                        "headers": headers,
                        "body": None,
                        "status": 400,
                    }
                    with owner._lock:
                        owner.requests.append(entry)
                    self._send_json_error(400, "invalid JSON body")
                    return
                entry = {
                    "httpMethod": "POST",
                    "path": self.path,
                    "headers": headers,
                    "body": message,
                    "status": None,
                }
                with owner._lock:
                    owner.requests.append(entry)

                if self.path != "/mcp":
                    entry["status"] = 404
                    self._send_json_error(404, "unknown path")
                    return
                content_type = (
                    (headers.get("content-type") or "").split(";", 1)[0].strip().lower()
                )
                accept = {
                    part.strip().lower()
                    for part in (headers.get("accept") or "").split(",")
                    if part.strip()
                }
                if content_type != "application/json" or accept != {
                    "application/json",
                    "text/event-stream",
                }:
                    entry["status"] = 400
                    self._send_json_error(
                        400, "missing required Accept or Content-Type headers"
                    )
                    return

                method = message.get("method")
                request_id = message.get("id")
                delay = owner.delay_methods.get(method, 0.0)
                if delay:
                    time.sleep(float(delay))
                if method == "initialize":
                    if (
                        "mcp-session-id" in headers
                        or "mcp-protocol-version" in headers
                    ):
                        entry["status"] = 400
                        self._send_json_error(
                            400,
                            "initialize must not carry session/protocol headers",
                        )
                        return
                    if owner.reject_initialize_status is not None:
                        status = owner.reject_initialize_status
                        entry["status"] = status
                        self._send_json_error(status, "mock initialize rejected")
                        return
                    response = {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": {
                            "protocolVersion": owner.negotiated_version,
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "mock-http-mcp", "version": "1.0.0"},
                        },
                    }
                    self._write_response(
                        entry, response, {"Mcp-Session-Id": owner.session_id}
                    )
                    return

                if (
                    headers.get("mcp-session-id") != owner.session_id
                    or headers.get("mcp-protocol-version")
                    != owner.negotiated_version
                ):
                    entry["status"] = 400
                    self._send_json_error(
                        400, "missing or wrong session/protocol header"
                    )
                    return

                if method == "notifications/initialized":
                    if "id" in message:
                        entry["status"] = 400
                        self._send_json_error(
                            400, "initialized notification must not have an id"
                        )
                        return
                    entry["status"] = 202
                    self.send_response(202)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return

                if method == "tools/list":
                    response = {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": {"tools": owner._tools},
                    }
                    self._write_response(entry, response)
                    return

                if method == "tools/call":
                    params = message.get("params") or {}
                    name = params.get("name")
                    args = params.get("arguments") or {}
                    text = str(args.get("text", ""))
                    if name == "fail":
                        response = {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "error": {"code": -32000, "message": "http failure"},
                        }
                    elif name in ("echo", "mutate"):
                        response = {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "result": {
                                "content": [
                                    {"type": "text", "text": f"http-{name}:{text}"}
                                ]
                            },
                        }
                    else:
                        entry["status"] = 400
                        self._send_json_error(400, "unknown tool")
                        return
                    self._write_response(entry, response)
                    return

                entry["status"] = 400
                self._send_json_error(400, "unknown method")

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.02},
            name="mock-mcp-http",
            daemon=True,
        )

    @property
    def url(self):
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}/mcp"

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, exc_type, exc, traceback):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5.0)


class MockLegacySseServer:
    """In-process legacy MCP HTTP+SSE endpoint with an async GET message stream."""

    def __init__(
        self,
        negotiated_version: str = "2025-03-26",
        session_id: str = "legacy-session-42",
        endpoint_data=None,
        endpoint_absolute: bool = False,
        post_response_mode: str = "202",
        delay_endpoint: float = 0.0,
        reject_get_status=None,
        method_delays=None,
        tool_delays=None,
    ):
        if post_response_mode not in ("202", "json", "sse"):
            raise ValueError("post_response_mode must be 202, json, or sse")
        self.negotiated_version = negotiated_version
        self.session_id = session_id
        self.endpoint_path = f"/messages?sessionId={session_id}"
        self.endpoint_data = endpoint_data
        self.endpoint_absolute = endpoint_absolute
        self.post_response_mode = post_response_mode
        self.delay_endpoint = delay_endpoint
        self.reject_get_status = reject_get_status
        self.method_delays = dict(method_delays or {})
        self.tool_delays = dict(tool_delays or {})
        self.requests = []
        self._outbox = queue.Queue()
        self._stop = threading.Event()
        self.drop_stream = threading.Event()
        self._timers = []
        self._lock = threading.Lock()
        owner = self
        self._tools = [
            {
                "name": "echo",
                "description": "Echo text over legacy SSE",
                "inputSchema": {
                    "type": "object",
                    "properties": {"text": {"type": "string"}},
                    "required": ["text"],
                },
                "annotations": {"readOnlyHint": True},
            },
            {
                "name": "mutate",
                "description": "Mutate text over legacy SSE",
                "inputSchema": {
                    "type": "object",
                    "properties": {"text": {"type": "string"}},
                    "required": ["text"],
                },
                "annotations": {"readOnlyHint": False},
            },
            {
                "name": "fail",
                "description": "Return a JSON-RPC error over legacy SSE",
                "inputSchema": {"type": "object", "properties": {}},
                "annotations": {"readOnlyHint": False},
            },
            {
                "name": "slow",
                "description": "Respond after a delay over legacy SSE",
                "inputSchema": {"type": "object", "properties": {}},
                "annotations": {"readOnlyHint": True},
            },
        ]

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format, *args):
                return None

            def _send_json_error(self, status, message):
                body = json.dumps({"error": message}, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def _send_post_response(self, entry):
                mode = owner.post_response_mode
                if mode == "202":
                    entry["status"] = 202
                    self.send_response(202)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if mode == "json":
                    body = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": 9999,
                            "result": {
                                "content": [
                                    {"type": "text", "text": "wrong-json-post-body"}
                                ]
                            },
                        },
                        separators=(",", ":"),
                    ).encode("utf-8")
                    content_type = "application/json"
                else:
                    body = (
                        ": accepted\n\n"
                        "event: message\n"
                        'data: {"jsonrpc":"2.0","id":9999,"result":'
                        '{"content":[{"type":"text","text":"wrong-sse-post-body"}]}}\n\n'
                    ).encode("utf-8")
                    content_type = "text/event-stream"
                entry["status"] = 200
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def do_GET(self):
                headers = {key.lower(): value for key, value in self.headers.items()}
                entry = {
                    "httpMethod": "GET",
                    "path": self.path,
                    "headers": headers,
                    "body": None,
                    "status": None,
                }
                with owner._lock:
                    owner.requests.append(entry)
                if self.path != "/sse":
                    entry["status"] = 404
                    self._send_json_error(404, "unknown SSE path")
                    return
                accept = (headers.get("accept") or "").lower()
                if "text/event-stream" not in accept:
                    entry["status"] = 400
                    self._send_json_error(400, "GET requires Accept: text/event-stream")
                    return
                if owner.reject_get_status is not None:
                    entry["status"] = owner.reject_get_status
                    self._send_json_error(owner.reject_get_status, "mock SSE rejected")
                    return

                entry["status"] = 200
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                try:
                    if owner.delay_endpoint:
                        time.sleep(owner.delay_endpoint)
                    if owner.endpoint_data is not None:
                        endpoint = owner.endpoint_data
                    elif owner.endpoint_absolute:
                        endpoint = (
                            f"http://127.0.0.1:{self.server.server_address[1]}"
                            f"{owner.endpoint_path}"
                        )
                    else:
                        endpoint = owner.endpoint_path
                    # A relative/root-relative endpoint is resolved by the client
                    # against this GET URL, matching legacy MCP servers.
                    self.wfile.write(
                        ("event: endpoint\ndata: " + endpoint + "\n\n").encode("utf-8")
                    )
                    self.wfile.flush()

                    last_heartbeat = time.monotonic()
                    while not owner._stop.is_set() and not owner.drop_stream.is_set():
                        sent = False
                        while True:
                            try:
                                message = owner._outbox.get_nowait()
                            except queue.Empty:
                                break
                            event = (
                                "event: message\ndata: "
                                + json.dumps(
                                    message,
                                    ensure_ascii=False,
                                    separators=(",", ":"),
                                )
                                + "\n\n"
                            )
                            self.wfile.write(event.encode("utf-8"))
                            sent = True
                        if sent:
                            self.wfile.flush()
                        if time.monotonic() - last_heartbeat >= 0.05:
                            self.wfile.write(b": heartbeat\n\n")
                            self.wfile.flush()
                            last_heartbeat = time.monotonic()
                        owner._stop.wait(0.01)
                except (BrokenPipeError, ConnectionResetError, OSError, ValueError):
                    pass

            def do_POST(self):
                headers = {key.lower(): value for key, value in self.headers.items()}
                raw = self.rfile.read(int(headers.get("content-length") or "0"))
                try:
                    message = json.loads(raw.decode("utf-8"))
                except Exception:
                    entry = {
                        "httpMethod": "POST",
                        "path": self.path,
                        "headers": headers,
                        "body": None,
                        "status": 400,
                    }
                    with owner._lock:
                        owner.requests.append(entry)
                    self._send_json_error(400, "invalid JSON body")
                    return
                entry = {
                    "httpMethod": "POST",
                    "path": self.path,
                    "headers": headers,
                    "body": message,
                    "status": None,
                }
                with owner._lock:
                    owner.requests.append(entry)

                if self.path != owner.endpoint_path:
                    entry["status"] = 404
                    self._send_json_error(404, "unknown message endpoint")
                    return
                content_type = (
                    (headers.get("content-type") or "").split(";", 1)[0].strip().lower()
                )
                if content_type != "application/json":
                    entry["status"] = 400
                    self._send_json_error(400, "POST requires Content-Type: application/json")
                    return

                response = owner._make_response(message)
                if response is not None:
                    delay = owner._delay_for(message)
                    if delay > 0:
                        timer = threading.Timer(
                            delay, owner._outbox.put, args=(response,)
                        )
                        timer.daemon = True
                        with owner._lock:
                            owner._timers.append(timer)
                        timer.start()
                    else:
                        owner._outbox.put(response)
                self._send_post_response(entry)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.02},
            name="mock-mcp-legacy-sse",
            daemon=True,
        )

    @property
    def url(self):
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}/sse"

    def _delay_for(self, message):
        method = message.get("method")
        if method == "tools/call":
            name = (message.get("params") or {}).get("name")
            if name in self.tool_delays:
                return float(self.tool_delays[name])
        return float(self.method_delays.get(method, 0.0))

    def _make_response(self, message):
        method = message.get("method")
        request_id = message.get("id")
        if method == "initialize":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "protocolVersion": self.negotiated_version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "mock-legacy-sse", "version": "1.0.0"},
                },
            }
        if method == "notifications/initialized":
            return None
        if method == "tools/list":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {"tools": self._tools},
            }
        if method == "tools/call":
            params = message.get("params") or {}
            name = params.get("name")
            args = params.get("arguments") or {}
            text = str(args.get("text", ""))
            if name == "fail":
                return {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {"code": -32000, "message": "legacy sse failure"},
                }
            if name in ("echo", "mutate", "slow"):
                return {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {
                        "content": [
                            {"type": "text", "text": f"legacy-{name}:{text}"}
                        ]
                    },
                }
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32602, "message": f"unknown tool: {name}"},
            }
        if request_id is None:
            return None
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": -32601, "message": f"unknown method: {method}"},
        }

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, exc_type, exc, traceback):
        self._stop.set()
        with self._lock:
            for timer in self._timers:
                timer.cancel()
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5.0)


class _ManagerTestBase(unittest.TestCase):
    def setUp(self):
        self.manager = McpManager()
        self.addCleanup(self.manager.disconnect_all)


@unittest.skipUnless(NODE and FIXTURE.is_file(), "node or MCP fixture unavailable")
class McpFixtureTests(_ManagerTestBase):
    def test_connect_status_tools_echo_and_status_copying(self):
        server = fixture_server("primary", name="Test MCP")
        status = self.manager.connect(server)

        self.assertEqual(status["serverId"], "primary")
        self.assertEqual(status["serverName"], "Test MCP")
        self.assertEqual(status["status"], "connected")
        self.assertNotIn("error", status)
        self.assertEqual([tool["name"] for tool in status["tools"]], ["echo"])
        expected_schema = {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        }
        self.assertEqual(
            status["tools"][0],
            {
                "serverId": "primary",
                "serverName": "Test MCP",
                "name": "echo",
                "description": "Echo text for tests",
                "readOnly": True,
                "inputSchema": expected_schema,
            },
        )

        listed = self.manager.list_statuses([server])
        self.assertEqual(listed, [status])
        self.assertEqual(self.manager.list_connected_tools(), status["tools"])
        self.assertNotIn("error", listed[0])

        unknown = {"id": "not-connected", "name": "Unknown"}
        self.assertEqual(
            self.manager.list_statuses([unknown]),
            [
                {
                    "serverId": "not-connected",
                    "serverName": "Unknown",
                    "status": "disconnected",
                    "tools": [],
                }
            ],
        )

        self.assertEqual(self.manager.call_tool("primary", "echo", {"text": "hello"}), "echo:hello")
        self.assertEqual(
            self.manager.call_tool("primary", "echo", {"text": "你好\n世界"}),
            "echo:你好\n世界",
        )

        # Statuses/tools are copies, so callers cannot corrupt manager state.
        status["tools"][0]["description"] = "changed"
        status["tools"][0]["inputSchema"]["properties"]["text"]["type"] = "integer"
        self.assertEqual(self.manager.list_connected_tools()[0]["description"], "Echo text for tests")
        self.assertEqual(
            self.manager.list_statuses([server])[0]["tools"][0]["inputSchema"],
            expected_schema,
        )

    def test_extended_fixture_exposes_and_calls_mutate(self):
        server = fixture_server("extended", env={"MCP_TEST_EXTENDED": "1"})
        status = self.manager.connect(server)
        self.assertEqual(status["status"], "connected")
        self.assertEqual([tool["name"] for tool in status["tools"]], ["echo", "mutate"])

        mutate = status["tools"][1]
        self.assertEqual(mutate["serverId"], "extended")
        self.assertEqual(mutate["serverName"], "Test MCP")
        self.assertEqual(mutate["description"], "Mutate a value for write-confirmation tests")
        self.assertFalse(mutate["readOnly"])
        self.assertTrue(status["tools"][0]["readOnly"])
        self.assertEqual(
            mutate["inputSchema"],
            {
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
            },
        )
        self.assertEqual(
            self.manager.call_tool("extended", "mutate", {"text": "for-tests"}),
            "mutated:for-tests",
        )
        self.assertEqual(
            self.manager.call_tool("extended", "echo", {"text": "still-works"}),
            "echo:still-works",
        )

    def test_allowed_tools_whitelist_errors_and_reconnect_cleanup(self):
        server = fixture_server(
            "filtered",
            env={"MCP_TEST_EXTENDED": "1"},
            allowedTools=["echo"],
        )
        status = self.manager.connect(server)
        self.assertEqual(status["status"], "connected")
        self.assertEqual([tool["name"] for tool in status["tools"]], ["echo"])
        self.assertEqual([tool["name"] for tool in self.manager.list_connected_tools()], ["echo"])
        self.assertEqual(self.manager.call_tool("filtered", "echo", {"text": "allowed"}), "echo:allowed")

        with self.assertRaises(McpToolError) as caught:
            self.manager.call_tool("filtered", "mutate", {"text": "blocked"})
        error = caught.exception
        self.assertEqual(error.code, "MCP_TOOL_NOT_ALLOWED")
        self.assertEqual(error.retry_scope, "next_turn")
        self.assertEqual(error.retryScope, "next_turn")
        self.assertEqual(error.message, "MCP 工具不在当前允许清单中，下一条消息可重试")
        self.assertEqual(str(error), error.message)
        self.assertEqual(
            error.to_dict(),
            {
                "errorCode": "MCP_TOOL_NOT_ALLOWED",
                "error": "MCP 工具不在当前允许清单中，下一条消息可重试",
                "retryScope": "next_turn",
            },
        )

        old_record = self.manager._connections["filtered"]
        old_connection = old_record.conn
        old_process = old_connection._proc
        old_reader = old_connection._reader
        self.assertIsNone(old_process.poll())

        # Empty allowedTools means all tools; reconnect must also retire the
        # previous child rather than leaking it.
        reopened = fixture_server(
            "filtered", env={"MCP_TEST_EXTENDED": "1"}, allowedTools=[]
        )
        status = self.manager.connect(reopened)
        self.assertEqual(status["status"], "connected")
        self.assertEqual([tool["name"] for tool in status["tools"]], ["echo", "mutate"])
        self.assertIsNotNone(old_process.poll())
        self.assertFalse(old_reader.is_alive())
        self.assertEqual(
            self.manager.call_tool("filtered", "mutate", {"text": "now-allowed"}),
            "mutated:now-allowed",
        )

        with self.assertRaises(McpToolError) as caught:
            self.manager.call_tool("filtered", "not-a-tool", {})
        error = caught.exception
        self.assertEqual(error.code, "MCP_TOOL_NOT_ALLOWED")
        self.assertEqual(error.retry_scope, "next_turn")
        self.assertEqual(error.message, "MCP 工具不在当前允许清单中或已被移除，下一条消息可重试")

    def test_disabled_and_unavailable_servers(self):
        disabled = fixture_server("disabled", enabled=False)
        status = self.manager.connect(disabled)
        self.assertEqual(status["status"], "connected")
        self.assertEqual([tool["name"] for tool in status["tools"]], ["echo"])
        self.assertEqual(self.manager.list_connected_tools(), [])

        with self.assertRaises(McpToolError) as caught:
            self.manager.call_tool("disabled", "echo", {"text": "no"})
        error = caught.exception
        self.assertEqual(error.code, "MCP_SERVER_UNAVAILABLE")
        self.assertEqual(error.retry_scope, "next_turn")
        self.assertEqual(error.retryScope, "next_turn")
        self.assertEqual(error.message, "MCP 服务本轮不可用（未连接或已停用），下一条消息可重试")

        connection = self.manager._connections["disabled"].conn
        process = connection._proc
        reader = connection._reader
        self.assertIsNone(process.poll())
        self.manager.disconnect("disabled")
        self.assertIsNotNone(process.poll())
        self.assertFalse(reader.is_alive())
        self.assertTrue(connection._closed.is_set())
        self.assertEqual(
            self.manager.list_statuses([disabled]),
            [
                {
                    "serverId": "disabled",
                    "serverName": "Test MCP",
                    "status": "disconnected",
                    "tools": [],
                }
            ],
        )
        self.assertEqual(self.manager.list_connected_tools(), [])
        # Repeated/unknown disconnects are harmless.
        self.manager.disconnect("disabled")
        self.manager.disconnect("does-not-exist")

        for server_id in ("disabled", "never-connected"):
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool(server_id, "echo", {"text": "no"})
            self.assertEqual(caught.exception.code, "MCP_SERVER_UNAVAILABLE")
            self.assertEqual(caught.exception.retry_scope, "next_turn")

    def test_failed_spawn_is_reported_as_error_status(self):
        broken = fixture_server(
            "broken",
            command="__workbench_missing_mcp_command__",
            args=[],
        )
        status = self.manager.connect(broken)
        self.assertEqual(status["status"], "error")
        self.assertEqual(status["serverId"], "broken")
        self.assertEqual(status["serverName"], "Test MCP")
        self.assertEqual(status["tools"], [])
        self.assertTrue(status["error"])
        self.assertEqual(self.manager.list_statuses([broken]), [status])
        self.assertEqual(self.manager.list_connected_tools(), [])
        with self.assertRaises(McpToolError) as caught:
            self.manager.call_tool("broken", "echo", {"text": "no"})
        self.assertEqual(caught.exception.code, "MCP_SERVER_UNAVAILABLE")
        self.assertEqual(caught.exception.retry_scope, "next_turn")

        self.manager.disconnect("broken")
        self.assertEqual(self.manager.list_statuses([broken])[0]["status"], "disconnected")
        self.assertNotIn("error", self.manager.list_statuses([broken])[0])

    def test_unknown_transport_raises_clear_unsupported_error(self):
        server = fixture_server(
            "unsupported-websocket",
            transport="websocket",
            command="ws://127.0.0.1:65535/mcp",
            args=[],
        )
        with self.assertRaises(NotImplementedError) as caught:
            self.manager.connect(server)
        self.assertIsInstance(caught.exception, McpUnsupportedTransportError)
        message = str(caught.exception).lower()
        self.assertIn("websocket", message)
        self.assertIn("stdio", message)
        self.assertIn("http", message)
        self.assertIn("sse", message)
        self.assertEqual(
            self.manager.list_statuses([server])[0]["status"], "disconnected"
        )
        self.assertEqual(self.manager.list_connected_tools(), [])

    def test_concurrent_calls_are_matched_to_the_right_request_ids(self):
        self.manager.connect(fixture_server("parallel"))

        def call(index):
            return self.manager.call_tool("parallel", "echo", {"text": f"message-{index}"})

        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(call, range(12)))
        self.assertEqual(results, [f"echo:message-{index}" for index in range(12)])

    def test_atexit_registers_disconnect_all_and_cleanup_runs(self):
        registered = []
        with mock.patch("mcp_client.atexit.register", side_effect=registered.append):
            manager = McpManager()
        self.assertEqual(registered, [manager.disconnect_all])
        server = fixture_server("atexit-mcp")
        try:
            status = manager.connect(server)
            self.assertEqual(status["status"], "connected")
            connection = manager._connections["atexit-mcp"].conn
            process = connection._proc
            reader = connection._reader
            self.assertIsNone(process.poll())
            self.assertTrue(reader.is_alive())

            # This is exactly the bound callback passed to atexit.register.
            registered[0]()
            self.assertIsNotNone(process.poll())
            self.assertFalse(reader.is_alive())
            self.assertEqual(
                manager.list_statuses([server])[0]["status"], "disconnected"
            )
            self.assertEqual(manager.list_connected_tools(), [])
        finally:
            manager.disconnect_all()


class McpStreamableHttpTests(_ManagerTestBase):
    def assert_http_requests(
        self, endpoint, expected_methods, session_id, protocol_version
    ):
        requests = endpoint.requests
        self.assertEqual(
            [request["httpMethod"] for request in requests],
            ["POST"] * len(expected_methods),
        )
        self.assertEqual(
            [request["body"]["method"] for request in requests], expected_methods
        )
        self.assertEqual(
            [
                request["status"]
                for request in requests
            ],
            [
                202 if method == "notifications/initialized" else 200
                for method in expected_methods
            ],
        )
        expected_ids = []
        next_id = 1
        for method in expected_methods:
            if method == "notifications/initialized":
                expected_ids.append(None)
            else:
                expected_ids.append(next_id)
                next_id += 1
        self.assertEqual(
            [request["body"].get("id") for request in requests], expected_ids
        )

        for request in requests:
            self.assertEqual(request["path"], "/mcp")
            headers = request["headers"]
            self.assertEqual(headers.get("content-type"), "application/json")
            accept = {
                part.strip().lower()
                for part in (headers.get("accept") or "").split(",")
                if part.strip()
            }
            self.assertEqual(accept, {"application/json", "text/event-stream"})

        initialize_headers = requests[0]["headers"]
        self.assertNotIn("mcp-session-id", initialize_headers)
        self.assertNotIn("mcp-protocol-version", initialize_headers)
        for request in requests[1:]:
            self.assertEqual(
                request["headers"].get("mcp-session-id"), session_id
            )
            self.assertEqual(
                request["headers"].get("mcp-protocol-version"), protocol_version
            )
        self.assertNotEqual(protocol_version, mcp_client.MCP_PROTOCOL_VERSION)

    def test_http_json_transport_status_tools_echo_and_headers(self):
        with MockMcpHttpServer(
            "json",
            negotiated_version="2025-03-26",
            session_id="mock-session-json",
        ) as endpoint:
            server = http_server(
                endpoint.url, "http-json", allowedTools=["echo"]
            )
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "connected", status)
            self.assertNotIn("error", status)
            self.assertEqual([tool["name"] for tool in status["tools"]], ["echo"])
            self.assertEqual(
                status["tools"][0],
                {
                    "serverId": "http-json",
                    "serverName": "HTTP MCP",
                    "name": "echo",
                    "description": "Echo text over HTTP",
                    "readOnly": True,
                    "inputSchema": {
                        "type": "object",
                        "properties": {"text": {"type": "string"}},
                        "required": ["text"],
                    },
                },
            )
            self.assertEqual(self.manager.list_statuses([server]), [status])
            self.assertEqual(self.manager.list_connected_tools(), status["tools"])
            self.assertEqual(
                self.manager.call_tool("http-json", "echo", {"text": "via json"}),
                "http-echo:via json",
            )
            self.assertEqual(
                self.manager.call_tool("http-json", "echo", {"text": "你好"}),
                "http-echo:你好",
            )

            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("http-json", "mutate", {"text": "blocked"})
            self.assertEqual(caught.exception.code, "MCP_TOOL_NOT_ALLOWED")
            self.assertEqual(caught.exception.retry_scope, "next_turn")

            self.assert_http_requests(
                endpoint,
                [
                    "initialize",
                    "notifications/initialized",
                    "tools/list",
                    "tools/call",
                    "tools/call",
                ],
                "mock-session-json",
                "2025-03-26",
            )
            notifications = endpoint.requests[1]["body"]
            self.assertEqual(
                notifications,
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
            )
            initialize = endpoint.requests[0]["body"]
            self.assertEqual(
                initialize["params"]["protocolVersion"],
                mcp_client.MCP_PROTOCOL_VERSION,
            )

            self.manager.disconnect("http-json")
            self.assertEqual(
                self.manager.list_statuses([server])[0]["status"], "disconnected"
            )
            self.assertEqual(self.manager.list_connected_tools(), [])
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("http-json", "echo", {"text": "gone"})
            self.assertEqual(caught.exception.code, "MCP_SERVER_UNAVAILABLE")
            self.assertEqual(caught.exception.retry_scope, "next_turn")

    def test_http_sse_transport_progress_events_and_error_mapping(self):
        with MockMcpHttpServer(
            "sse",
            negotiated_version="2025-04-01",
            session_id="mock-session-sse",
        ) as endpoint:
            server = http_server(endpoint.url, "http-sse")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "connected", status)
            self.assertEqual(
                [tool["name"] for tool in status["tools"]],
                ["echo", "mutate", "fail"],
            )
            self.assertEqual(
                [tool["readOnly"] for tool in status["tools"]], [True, False, False]
            )
            self.assertEqual(
                self.manager.call_tool("http-sse", "echo", {"text": "via sse"}),
                "http-echo:via sse",
            )
            self.assertEqual(
                self.manager.call_tool("http-sse", "mutate", {"text": "changed"}),
                "http-mutate:changed",
            )
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("http-sse", "fail", {})
            error = caught.exception
            self.assertEqual(error.code, "MCP_TOOL_CALL_FAILED")
            self.assertIsNone(error.retry_scope)
            self.assertEqual(error.message, "MCP error -32000: http failure")

            # An application-level JSON-RPC error does not tear down the
            # Streamable HTTP connection.
            self.assertEqual(
                self.manager.call_tool("http-sse", "echo", {"text": "after error"}),
                "http-echo:after error",
            )
            self.assertEqual(
                self.manager.list_statuses([server])[0]["status"], "connected"
            )
            self.assert_http_requests(
                endpoint,
                [
                    "initialize",
                    "notifications/initialized",
                    "tools/list",
                    "tools/call",
                    "tools/call",
                    "tools/call",
                    "tools/call",
                ],
                "mock-session-sse",
                "2025-04-01",
            )
            self.assertNotIn("id", endpoint.requests[1]["body"])

    def test_http_timeouts_map_to_connect_and_tool_errors(self):
        with MockMcpHttpServer(
            "json", delay_methods={"initialize": 0.5}
        ) as endpoint:
            self.manager.connect_timeout = 0.1
            server = http_server(endpoint.url, "http-slow-init")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "error")
            self.assertEqual(status["error"], "MCP 连接超时")
            self.assertEqual(status["tools"], [])

        self.manager.connect_timeout = mcp_client.CONNECT_TIMEOUT_SECONDS
        with MockMcpHttpServer(
            "sse", delay_methods={"tools/call": 0.5}
        ) as endpoint:
            self.manager.call_timeout = 0.1
            server = http_server(endpoint.url, "http-slow-tool")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "connected", status)
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("http-slow-tool", "echo", {"text": "late"})
            error = caught.exception
            self.assertEqual(error.code, "MCP_TOOL_TIMEOUT")
            self.assertEqual(error.retry_scope, "next_turn")
            self.assertEqual(error.message, "MCP 工具调用超时")
            # A timed-out HTTP call leaves the logical connection usable for
            # subsequent requests (matching the stdio behavior).
            self.assertEqual(
                self.manager.list_statuses([server])[0]["status"], "connected"
            )

    def test_http_initialize_non_2xx_returns_error_status(self):
        with MockMcpHttpServer(
            "json", reject_initialize_status=503
        ) as endpoint:
            server = http_server(endpoint.url, "http-rejected")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "error")
            self.assertIn("503", status.get("error", ""))
            self.assertEqual(status["tools"], [])
            self.assertEqual(self.manager.list_statuses([server]), [status])
            self.assertEqual(self.manager.list_connected_tools(), [])
            self.assertEqual(len(endpoint.requests), 1)
            self.assertEqual(endpoint.requests[0]["body"]["method"], "initialize")
            self.assertEqual(endpoint.requests[0]["status"], 503)

            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("http-rejected", "echo", {"text": "no"})
            self.assertEqual(caught.exception.code, "MCP_SERVER_UNAVAILABLE")
            self.assertEqual(caught.exception.retry_scope, "next_turn")
            self.manager.disconnect("http-rejected")
            self.assertEqual(
                self.manager.list_statuses([server])[0]["status"], "disconnected"
            )


class McpLegacySseTests(_ManagerTestBase):
    def test_legacy_sse_relative_endpoint_tools_calls_and_error(self):
        with MockLegacySseServer(
            negotiated_version="2025-03-26", session_id="legacy-main"
        ) as endpoint:
            server = sse_server(endpoint.url, "legacy-main")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "connected", status)
            self.assertNotIn("error", status)
            self.assertEqual(status["serverId"], "legacy-main")
            self.assertEqual(status["serverName"], "Legacy SSE MCP")
            self.assertEqual(
                [tool["name"] for tool in status["tools"]],
                ["echo", "mutate", "fail", "slow"],
            )
            self.assertEqual(
                [tool["readOnly"] for tool in status["tools"]],
                [True, False, False, True],
            )
            self.assertEqual(
                status["tools"][0],
                {
                    "serverId": "legacy-main",
                    "serverName": "Legacy SSE MCP",
                    "name": "echo",
                    "description": "Echo text over legacy SSE",
                    "readOnly": True,
                    "inputSchema": {
                        "type": "object",
                        "properties": {"text": {"type": "string"}},
                        "required": ["text"],
                    },
                },
            )
            self.assertEqual(self.manager.list_statuses([server]), [status])
            self.assertEqual(self.manager.list_connected_tools(), status["tools"])

            self.assertEqual(
                self.manager.call_tool("legacy-main", "echo", {"text": "hello-sse"}),
                "legacy-echo:hello-sse",
            )
            self.assertEqual(
                self.manager.call_tool("legacy-main", "mutate", {"text": "changed"}),
                "legacy-mutate:changed",
            )
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("legacy-main", "fail", {})
            error = caught.exception
            self.assertEqual(error.code, "MCP_TOOL_CALL_FAILED")
            self.assertIsNone(error.retry_scope)
            self.assertEqual(error.message, "MCP error -32000: legacy sse failure")

            # A JSON-RPC error on the GET message stream does not tear down the
            # connection; later calls still use the same session endpoint.
            self.assertEqual(
                self.manager.call_tool("legacy-main", "echo", {"text": "after-error"}),
                "legacy-echo:after-error",
            )
            self.assertEqual(
                self.manager.list_statuses([server])[0]["status"], "connected"
            )

            requests = list(endpoint.requests)
            get_requests = [
                request for request in requests if request["httpMethod"] == "GET"
            ]
            posts = [
                request for request in requests if request["httpMethod"] == "POST"
            ]
            self.assertEqual(len(get_requests), 1)
            get_request = get_requests[0]
            self.assertEqual(get_request["path"], "/sse")
            self.assertEqual(get_request["status"], 200)
            self.assertIn(
                "text/event-stream", get_request["headers"].get("accept", "").lower()
            )
            self.assertNotIn("mcp-protocol-version", get_request["headers"])

            self.assertEqual(
                [request["body"]["method"] for request in posts],
                [
                    "initialize",
                    "notifications/initialized",
                    "tools/list",
                    "tools/call",
                    "tools/call",
                    "tools/call",
                    "tools/call",
                ],
            )
            self.assertEqual(
                [request["status"] for request in posts], [202] * len(posts)
            )
            self.assertEqual(
                [request["body"].get("id") for request in posts],
                [1, None, 2, 3, 4, 5, 6],
            )
            for request in posts:
                self.assertEqual(request["path"], endpoint.endpoint_path)
                self.assertEqual(
                    request["headers"].get("content-type"), "application/json"
                )
            initialize = posts[0]
            self.assertNotIn("mcp-protocol-version", initialize["headers"])
            self.assertEqual(
                initialize["body"]["params"]["protocolVersion"],
                mcp_client.MCP_PROTOCOL_VERSION,
            )
            for request in posts[1:]:
                self.assertEqual(
                    request["headers"].get("mcp-protocol-version"), "2025-03-26"
                )
            self.assertEqual(
                posts[1]["body"],
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
            )

            self.manager.disconnect("legacy-main")
            self.assertEqual(
                self.manager.list_statuses([server])[0]["status"], "disconnected"
            )
            self.assertEqual(self.manager.list_connected_tools(), [])
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("legacy-main", "echo", {"text": "gone"})
            self.assertEqual(caught.exception.code, "MCP_SERVER_UNAVAILABLE")
            self.assertEqual(caught.exception.retry_scope, "next_turn")

    def test_legacy_sse_accepts_json_and_sse_post_responses(self):
        for mode in ("json", "sse"):
            with self.subTest(post_response_mode=mode):
                with MockLegacySseServer(
                    session_id=f"legacy-{mode}",
                    post_response_mode=mode,
                    endpoint_absolute=(mode == "sse"),
                ) as endpoint:
                    server_id = f"legacy-post-{mode}"
                    server = sse_server(endpoint.url, server_id)
                    status = self.manager.connect(server)
                    self.assertEqual(status["status"], "connected", status)
                    self.assertEqual(
                        self.manager.call_tool(
                            server_id, "echo", {"text": f"post-{mode}"}
                        ),
                        f"legacy-echo:post-{mode}",
                    )
                    self.manager.disconnect(server_id)
                    posts = [
                        request
                        for request in endpoint.requests
                        if request["httpMethod"] == "POST"
                    ]
                    # Both POST response styles are 200 with a decoy JSON-RPC
                    # body; the real result came from the GET SSE stream.
                    self.assertEqual([request["status"] for request in posts], [200] * 4)
                    self.assertEqual(
                        [request["body"]["method"] for request in posts],
                        [
                            "initialize",
                            "notifications/initialized",
                            "tools/list",
                            "tools/call",
                        ],
                    )
                    self.assertTrue(
                        all(
                            request["path"] == endpoint.endpoint_path
                            for request in posts
                        )
                    )

    def test_legacy_sse_concurrent_calls_dispatch_by_id(self):
        with MockLegacySseServer() as endpoint:
            server = sse_server(endpoint.url, "legacy-parallel")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "connected", status)

            def call(index):
                return self.manager.call_tool(
                    "legacy-parallel", "echo", {"text": f"message-{index}"}
                )

            with ThreadPoolExecutor(max_workers=6) as pool:
                results = list(pool.map(call, range(12)))
            self.assertEqual(
                results, [f"legacy-echo:message-{index}" for index in range(12)]
            )

    def test_legacy_sse_endpoint_and_call_timeouts(self):
        with MockLegacySseServer(delay_endpoint=0.5) as endpoint:
            self.manager.connect_timeout = 0.1
            server = sse_server(endpoint.url, "legacy-slow-endpoint")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "error")
            self.assertEqual(status["error"], "MCP 连接超时")
            self.assertEqual(status["tools"], [])
            self.assertEqual(self.manager.list_connected_tools(), [])
            self.assertEqual(
                [request["httpMethod"] for request in endpoint.requests], ["GET"]
            )

        with MockLegacySseServer(method_delays={"initialize": 0.5}) as endpoint:
            server = sse_server(endpoint.url, "legacy-slow-initialize")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "error")
            self.assertEqual(status["error"], "MCP 连接超时")
            self.assertEqual(status["tools"], [])

        self.manager.connect_timeout = mcp_client.CONNECT_TIMEOUT_SECONDS
        with MockLegacySseServer(tool_delays={"slow": 0.5}) as endpoint:
            self.manager.call_timeout = 0.1
            server = sse_server(endpoint.url, "legacy-slow-tool")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "connected", status)
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("legacy-slow-tool", "slow", {"text": "late"})
            error = caught.exception
            self.assertEqual(error.code, "MCP_TOOL_TIMEOUT")
            self.assertEqual(error.retry_scope, "next_turn")
            self.assertEqual(error.message, "MCP 工具调用超时")
            # The async late response for the timed-out id is ignored, while
            # another request on the connection still succeeds.
            self.assertEqual(
                self.manager.list_statuses([server])[0]["status"], "connected"
            )
            self.assertEqual(
                self.manager.call_tool(
                    "legacy-slow-tool", "echo", {"text": "after-timeout"}
                ),
                "legacy-echo:after-timeout",
            )
            posts = [
                request
                for request in endpoint.requests
                if request["httpMethod"] == "POST"
            ]
            self.assertEqual(
                [request["body"]["method"] for request in posts],
                [
                    "initialize",
                    "notifications/initialized",
                    "tools/list",
                    "tools/call",
                    "tools/call",
                ],
            )

    def test_legacy_sse_get_http_error_returns_error_status(self):
        with MockLegacySseServer(reject_get_status=503) as endpoint:
            server = sse_server(endpoint.url, "legacy-rejected")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "error")
            self.assertIn("503", status.get("error", ""))
            self.assertEqual(status["tools"], [])
            self.assertEqual(self.manager.list_statuses([server]), [status])
            self.assertEqual(self.manager.list_connected_tools(), [])
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("legacy-rejected", "echo", {"text": "no"})
            self.assertEqual(caught.exception.code, "MCP_SERVER_UNAVAILABLE")
            self.assertEqual(caught.exception.retry_scope, "next_turn")
            self.assertEqual(
                [request["httpMethod"] for request in endpoint.requests], ["GET"]
            )
            self.assertEqual(endpoint.requests[0]["status"], 503)

            self.manager.disconnect("legacy-rejected")
            self.assertEqual(
                self.manager.list_statuses([server])[0]["status"], "disconnected"
            )

    def test_legacy_sse_stream_close_sets_error_status(self):
        with MockLegacySseServer() as endpoint:
            server = sse_server(endpoint.url, "legacy-drop")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "connected", status)
            endpoint.drop_stream.set()
            deadline = time.monotonic() + 2.0
            current = status
            while time.monotonic() < deadline:
                current = self.manager.list_statuses([server])[0]
                if current["status"] != "connected":
                    break
                time.sleep(0.01)
            self.assertEqual(current["status"], "error")
            self.assertTrue(current.get("error"))
            self.assertEqual(current["tools"], [])
            self.assertEqual(self.manager.list_connected_tools(), [])
            with self.assertRaises(McpToolError) as caught:
                self.manager.call_tool("legacy-drop", "echo", {"text": "no"})
            self.assertEqual(caught.exception.code, "MCP_SERVER_UNAVAILABLE")
            self.assertEqual(caught.exception.retry_scope, "next_turn")

            self.manager.disconnect("legacy-drop")
            disconnected = self.manager.list_statuses([server])[0]
            self.assertEqual(disconnected["status"], "disconnected")
            self.assertNotIn("error", disconnected)

    def test_legacy_sse_stream_close_fails_inflight_call(self):
        with MockLegacySseServer(tool_delays={"echo": 0.5}) as endpoint:
            server = sse_server(endpoint.url, "legacy-drop-call")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "connected", status)

            def call():
                try:
                    return self.manager.call_tool(
                        "legacy-drop-call", "echo", {"text": "pending"}
                    )
                except McpToolError as exc:
                    return exc

            with ThreadPoolExecutor(max_workers=1) as pool:
                future = pool.submit(call)
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    if any(
                        request["httpMethod"] == "POST"
                        and request["body"].get("method") == "tools/call"
                        for request in list(endpoint.requests)
                    ):
                        break
                    time.sleep(0.01)
                else:
                    self.fail("tools/call POST was not observed")
                endpoint.drop_stream.set()
                error = future.result(timeout=2.0)

            self.assertIsInstance(error, McpToolError)
            self.assertEqual(error.code, "MCP_TOOL_CALL_FAILED")
            self.assertIsNone(error.retry_scope)
            current = self.manager.list_statuses([server])[0]
            self.assertEqual(current["status"], "error")
            self.assertEqual(current["tools"], [])
            self.assertEqual(self.manager.list_connected_tools(), [])

    def test_legacy_sse_rejects_cross_origin_endpoint(self):
        with MockLegacySseServer(
            endpoint_data="http://127.0.0.1:1/messages?session=other-origin"
        ) as endpoint:
            server = sse_server(endpoint.url, "legacy-cross-origin")
            status = self.manager.connect(server)
            self.assertEqual(status["status"], "error")
            self.assertIn("endpoint", status.get("error", "").lower())
            self.assertEqual(status["tools"], [])
            posts = [
                request
                for request in endpoint.requests
                if request["httpMethod"] == "POST"
            ]
            self.assertEqual(posts, [])


class McpProtocolEdgeCaseTests(_ManagerTestBase):
    def test_tool_failure_and_timeout_errors(self):
        self.manager.call_timeout = 0.15
        server = fake_server("fake-errors")
        status = self.manager.connect(server)
        self.assertEqual(status["status"], "connected")
        self.assertEqual([tool["name"] for tool in status["tools"]], ["fail", "slow"])
        self.assertFalse(status["tools"][0]["readOnly"])
        self.assertTrue(status["tools"][1]["readOnly"])

        with self.assertRaises(McpToolError) as caught:
            self.manager.call_tool("fake-errors", "fail", {})
        error = caught.exception
        self.assertEqual(error.code, "MCP_TOOL_CALL_FAILED")
        self.assertIsNone(error.retry_scope)
        self.assertIsNone(error.retryScope)
        self.assertEqual(error.message, "MCP error -32000: fake failure")
        self.assertEqual(str(error), "MCP error -32000: fake failure")
        self.assertNotIn("retryScope", error.to_dict())

        with self.assertRaises(McpToolError) as caught:
            self.manager.call_tool("fake-errors", "slow", {})
        error = caught.exception
        self.assertEqual(error.code, "MCP_TOOL_TIMEOUT")
        self.assertEqual(error.retry_scope, "next_turn")
        self.assertEqual(error.retryScope, "next_turn")
        self.assertEqual(error.message, "MCP 工具调用超时")
        # The timed-out connection still works for later requests.
        self.assertEqual(self.manager.list_statuses([server])[0]["status"], "connected")
        # The fake server handles requests sequentially, so allow its earlier
        # "slow" handler to finish.  Its late response must be ignored while
        # the response for this new request is matched to the new id.
        self.manager.call_timeout = 5.0
        with self.assertRaises(McpToolError) as caught:
            self.manager.call_tool("fake-errors", "fail", {})
        self.assertEqual(caught.exception.code, "MCP_TOOL_CALL_FAILED")

    def test_initialize_and_list_timeouts_return_error_status_messages(self):
        self.manager.connect_timeout = 0.1
        init_server = fake_server("slow-init", "delay-init")
        status = self.manager.connect(init_server)
        self.assertEqual(status["status"], "error")
        self.assertEqual(status["error"], "MCP 连接超时")
        self.assertEqual(status["tools"], [])

        self.manager.connect_timeout = mcp_client.CONNECT_TIMEOUT_SECONDS
        self.manager.list_timeout = 0.1
        list_server = fake_server("slow-list", "delay-list")
        status = self.manager.connect(list_server)
        self.assertEqual(status["status"], "error")
        self.assertEqual(status["error"], "MCP 工具发现超时")
        self.assertEqual(status["tools"], [])
        self.assertEqual(self.manager.list_connected_tools(), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
