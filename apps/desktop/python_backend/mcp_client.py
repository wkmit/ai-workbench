"""Stdlib-only MCP manager for the Python sidecar.

The manager implements MCP ``stdio`` (newline-delimited JSON-RPC 2.0 over a
child's stdin/stdout, read by a background thread), Streamable HTTP (JSON-RPC
POST requests with JSON or SSE responses), and legacy HTTP+SSE (a GET event
stream plus JSON-RPC POSTs).  Public statuses and tools use the same camelCase
shapes as ``apps/desktop/src/main/mcp.ts``.
"""

from __future__ import annotations

import atexit
import contextlib
import copy
import json
import os
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any


CONNECT_TIMEOUT_SECONDS = 60.0
LIST_TIMEOUT_SECONDS = 30.0
CALL_TIMEOUT_SECONDS = 90.0
MCP_PROTOCOL_VERSION = "2025-06-18"

# Match @modelcontextprotocol/sdk's getDefaultEnvironment(): only inherit
# variables that are safe to hand to a child process.  Server-specific values
# from ``server["env"]`` are layered on top in _merged_environment().
_POSIX_DEFAULT_ENV_VARS = ("HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER")
_WINDOWS_DEFAULT_ENV_VARS = (
    "APPDATA",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "PATH",
    "PROCESSOR_ARCHITECTURE",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "TEMP",
    "USERNAME",
    "USERPROFILE",
    "PROGRAMFILES",
)

__all__ = ["McpManager", "McpToolError", "McpUnsupportedTransportError"]


class McpToolError(Exception):
    """An error exposed by call_tool(), compatible with TS McpToolError."""

    def __init__(self, code: str, message: str, retry_scope: str | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retry_scope = retry_scope

    @property
    def retryScope(self) -> str | None:
        """CamelCase alias for callers mirroring the TypeScript error field."""
        return self.retry_scope

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {"errorCode": self.code, "error": self.message}
        if self.retry_scope:
            result["retryScope"] = self.retry_scope
        return result


class McpUnsupportedTransportError(NotImplementedError):
    """Raised when a server specifies an unsupported transport value."""


class _RequestTimeout(Exception):
    pass


class _RpcError(Exception):
    def __init__(self, code: Any, message: Any, data: Any = None):
        self.code = code
        self.message = "" if message is None else str(message)
        self.data = data
        if code is None:
            text = self.message or "MCP 请求失败"
        else:
            text = f"MCP error {code}: {self.message}"
        super().__init__(text)


class _TransportClosed(Exception):
    pass


class _HttpError(Exception):
    pass


class _Pending:
    __slots__ = ("event", "result", "error")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: Any = None
        self.error: Exception | None = None


def _merged_environment(extra: Any) -> dict[str, str]:
    """Build the child environment from the SDK's safe baseline plus overrides."""
    parent = os.environ
    env: dict[str, str] = {}
    names = _WINDOWS_DEFAULT_ENV_VARS if os.name == "nt" else _POSIX_DEFAULT_ENV_VARS
    if os.name == "nt":
        parent_upper = {key.upper(): key for key in parent}
        for name in names:
            actual = parent_upper.get(name)
            if actual is None:
                continue
            value = parent[actual]
            if value.startswith("()"):
                continue
            env[name] = value
    else:
        for name in names:
            value = parent.get(name)
            if value is None or value.startswith("()"):
                continue
            env[name] = value
    if not isinstance(extra, dict):
        return env
    # Windows environment names are case-insensitive.  Remove a differently
    # cased inherited key so an override such as {"Path": ...} cannot coexist
    # with the baseline's "PATH".
    if os.name == "nt":
        by_upper = {key.upper(): key for key in env}
        for key, value in extra.items():
            name = str(key)
            existing = by_upper.get(name.upper())
            if existing is not None and existing != name:
                env.pop(existing, None)
            env[name] = str(value)
            by_upper[name.upper()] = name
    else:
        for key, value in extra.items():
            env[str(key)] = str(value)
    return env


def _normalise_server(server: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(server, dict):
        raise TypeError("MCP server config must be a dict")
    server_id = server.get("id")
    if server_id is None or str(server_id) == "":
        raise ValueError("MCP server id is required")
    args = server.get("args") or []
    if isinstance(args, (str, bytes)) or not isinstance(args, (list, tuple)):
        raise ValueError("MCP server args must be a list")
    env = server.get("env") or {}
    if not isinstance(env, dict):
        raise ValueError("MCP server env must be a dict")
    allowed = server.get("allowedTools") or []
    if isinstance(allowed, (str, bytes)) or not isinstance(allowed, (list, tuple, set)):
        raise ValueError("MCP server allowedTools must be a list")
    return {
        "id": str(server_id),
        "projectId": str(server.get("projectId") or ""),
        "name": str(server.get("name") or ""),
        "transport": server.get("transport", "stdio"),
        "command": server.get("command") or "",
        "args": [str(arg) for arg in args],
        "env": {str(key): value for key, value in env.items()},
        "allowedTools": [str(name) for name in allowed],
        # Like the TS manager, a missing/falsy enabled flag means disabled.
        "enabled": bool(server.get("enabled", False)),
    }


def _safe_message(error: BaseException, fallback: str = "MCP 连接失败") -> str:
    message = str(error)
    return message or fallback


def _tool_result_text(result: Any) -> str:
    """Mirror the TS manager's flattening of CallToolResult.content."""
    content = result.get("content") if isinstance(result, dict) else None
    parts: list[str] = []
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                text = item.get("text") or ""
                parts.append(text if isinstance(text, str) else str(text))
            else:
                item_type = item.get("type") if isinstance(item, dict) else None
                parts.append(f"[{item_type or 'content'}]")
    text = "\n".join(parts).strip()
    if text:
        return text
    return json.dumps(result, ensure_ascii=False, separators=(",", ":"))


class _Connection:
    """One stdio child process and its in-flight JSON-RPC requests."""

    def __init__(self, proc: subprocess.Popen[bytes], on_closed=None) -> None:
        self._proc = proc
        self._on_closed = on_closed
        self._pending: dict[int, _Pending] = {}
        self._pending_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._process_lock = threading.Lock()
        self._next_id = 1
        self._closed = threading.Event()
        self._closing = threading.Event()
        self._close_error = "MCP 服务连接已关闭"
        self._process_stopped = False
        self._reader = threading.Thread(
            target=self._read_loop,
            name=f"mcp-reader-{getattr(proc, 'pid', 'unknown')}",
            daemon=True,
        )

    def start_reader(self) -> None:
        self._reader.start()

    def notify(self, method: str, params: Any = None) -> None:
        message: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        try:
            payload = self._encode(message)
        except (TypeError, ValueError) as exc:
            raise _TransportClosed(f"MCP 消息序列化失败：{exc}") from exc
        try:
            self._write_payload(payload)
        except _TransportClosed:
            raise
        except Exception as exc:
            reason = f"MCP 服务写入失败：{exc}"
            self._mark_closed(reason)
            self._stop_process()
            raise _TransportClosed(self._close_error) from exc

    def request(self, method: str, params: Any, timeout: float) -> Any:
        pending = _Pending()
        with self._pending_lock:
            if self._closed.is_set() or self._closing.is_set():
                raise _TransportClosed(self._close_error)
            request_id = self._next_id
            self._next_id += 1
            self._pending[request_id] = pending
        try:
            payload = self._encode(
                {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
            )
        except BaseException:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise
        try:
            self._write_payload(payload)
        except _TransportClosed:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise
        except Exception as exc:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            reason = f"MCP 服务写入失败：{exc}"
            self._mark_closed(reason)
            self._stop_process()
            raise _TransportClosed(self._close_error) from exc

        if not pending.event.wait(timeout):
            # Resolve the timeout-versus-reader race while holding the same
            # lock the reader uses when it claims a pending request.
            with self._pending_lock:
                still_pending = self._pending.pop(request_id, None) is not None
            if still_pending:
                raise _RequestTimeout("MCP 请求超时")
            pending.event.wait()
        if pending.error is not None:
            raise pending.error
        return pending.result

    @staticmethod
    def _encode(message: dict[str, Any]) -> bytes:
        # ensure_ascii=False keeps non-ASCII tool arguments readable while
        # json.dumps still escapes embedded newlines, preserving one message
        # per line on the wire.
        return (json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")

    def _write_payload(self, payload: bytes) -> None:
        with self._write_lock:
            if self._closed.is_set() or self._closing.is_set():
                raise _TransportClosed(self._close_error)
            stdin = self._proc.stdin
            if stdin is None or stdin.closed:
                raise _TransportClosed(self._close_error)
            stdin.write(payload)
            stdin.flush()

    def _mark_closed(self, message: str) -> None:
        with self._pending_lock:
            if self._closed.is_set():
                return
            self._closed.set()
            self._close_error = message or "MCP 服务连接已关闭"
            pending_items = list(self._pending.values())
            self._pending.clear()
            for pending in pending_items:
                pending.error = _TransportClosed(self._close_error)
            for pending in pending_items:
                pending.event.set()
        # Never invoke manager callbacks while holding a connection lock.
        if not self._closing.is_set() and self._on_closed is not None:
            try:
                self._on_closed(self, self._close_error)
            except Exception:
                pass

    def _handle_message(self, message: Any) -> None:
        if isinstance(message, list):
            for item in message:
                self._handle_message(item)
            return
        if not isinstance(message, dict) or "id" not in message:
            # Server notifications (logging, progress, ...) need no response.
            return
        if "result" not in message and "error" not in message:
            # A server-initiated request is ignored: this client advertises no
            # sampling, roots, or elicitation capabilities.
            return
        request_id = message.get("id")
        with self._pending_lock:
            pending = self._pending.pop(request_id, None)
            if pending is None and isinstance(request_id, str):
                try:
                    pending = self._pending.pop(int(request_id), None)
                except ValueError:
                    pending = None
            if pending is None:
                # Usually a late response after the caller timed out.
                return
            try:
                if "error" in message:
                    error = message.get("error")
                    if isinstance(error, dict):
                        pending.error = _RpcError(
                            error.get("code"), error.get("message"), error.get("data")
                        )
                    else:
                        pending.error = _RpcError(
                            None, error if error is not None else "MCP 请求失败"
                        )
                else:
                    pending.result = message.get("result")
            except Exception as exc:
                pending.error = _RpcError(None, f"MCP 返回了无效的响应：{exc}")
            finally:
                # Always wake waiters after their pending entry was claimed.
                pending.event.set()

    def _read_loop(self) -> None:
        reason = "MCP 服务连接已关闭"
        stdout = self._proc.stdout
        try:
            while True:
                line = stdout.readline()
                if not line:
                    return_code = self._proc.poll()
                    if return_code is not None:
                        reason = f"MCP 服务连接已关闭（退出码 {return_code}）"
                    break
                if not line.strip():
                    continue
                try:
                    message = json.loads(line.decode("utf-8"))
                except Exception as exc:
                    reason = f"MCP 服务返回无效的 JSON-RPC 数据：{exc}"
                    break
                self._handle_message(message)
        except Exception as exc:
            reason = f"MCP 服务读取失败：{exc}"
        finally:
            self._mark_closed(reason)
            if not self._closing.is_set():
                # Reap a server that sent malformed data or died on its own.
                # close() will still do the final pipe cleanup when requested.
                self._stop_process()

    def _stop_process(self) -> None:
        with self._process_lock:
            if self._process_stopped:
                return
            process = self._proc
            try:
                if process.stdin is not None and not process.stdin.closed:
                    process.stdin.close()
            except Exception:
                pass
            if process.poll() is None:
                # Closing stdin gives a well-behaved server a brief chance to
                # exit; then terminate, and finally kill if it still hangs.
                try:
                    process.wait(timeout=0.2)
                except subprocess.TimeoutExpired:
                    try:
                        process.terminate()
                    except OSError:
                        pass
                    try:
                        process.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        try:
                            process.kill()
                        except OSError:
                            pass
                        try:
                            process.wait(timeout=2.0)
                        except subprocess.TimeoutExpired:
                            pass
            self._process_stopped = True

    def _close_streams(self) -> None:
        for stream in (self._proc.stdin, self._proc.stdout):
            try:
                if stream is not None and not stream.closed:
                    stream.close()
            except Exception:
                pass

    def close(self) -> None:
        self._closing.set()
        self._mark_closed("MCP 服务连接已关闭")
        self._stop_process()
        if self._reader is not threading.current_thread() and self._reader.is_alive():
            self._reader.join(timeout=2.0)
        self._close_streams()


def _response_status(response: Any) -> int | None:
    status = getattr(response, "status", None)
    if status is None:
        try:
            status = response.getcode()
        except Exception:
            status = None
    return status


def _media_type(value: Any) -> str:
    return str(value or "").split(";", 1)[0].strip().lower()


class _HttpConnection:
    """Streamable HTTP transport with a request/notify/close Manager interface.

    Each JSON-RPC message is its own POST.  This transport has no reader thread
    or persistent response stream: application/json bodies and SSE streams are
    consumed synchronously by the caller that issued the request.
    """

    def __init__(self, url: str, notify_timeout: float = CONNECT_TIMEOUT_SECONDS) -> None:
        if not isinstance(url, str) or not url.strip():
            raise ValueError("MCP HTTP endpoint URL is required")
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
            raise ValueError(f"MCP HTTP endpoint must be an http(s) URL: {url!r}")
        self._url = url
        self._notify_timeout = float(notify_timeout)
        self._state_lock = threading.RLock()
        self._next_id = 1
        self._session_id: str | None = None
        self._protocol_version: str | None = None
        self._closed = threading.Event()
        self._closing = False
        self._close_error = "MCP HTTP 连接已关闭"
        self._active_responses: list[Any] = []

    def start_reader(self) -> None:
        # Kept for interface compatibility with the stdio connection.
        return None

    def close(self) -> None:
        with self._state_lock:
            self._closing = True
            self._closed.set()
            active_responses = list(self._active_responses)
            self._active_responses.clear()
        for response in active_responses:
            try:
                response.close()
            except Exception:
                pass

    def _prepare_headers(self) -> dict[str, str]:
        with self._state_lock:
            if self._closing or self._closed.is_set():
                raise _TransportClosed(self._close_error)
            headers = {
                "Accept": "application/json, text/event-stream",
                "Content-Type": "application/json",
            }
            if self._session_id:
                headers["Mcp-Session-Id"] = self._session_id
            if self._protocol_version:
                headers["MCP-Protocol-Version"] = self._protocol_version
            return headers

    def _capture_response_headers(self, headers: Any) -> None:
        if headers is None:
            return
        try:
            session_id = headers.get("Mcp-Session-Id")
        except Exception:
            session_id = None
        if session_id:
            with self._state_lock:
                if not self._closing and not self._closed.is_set():
                    self._session_id = str(session_id)

    def _set_protocol_version(self, result: Any) -> None:
        version = result.get("protocolVersion") if isinstance(result, dict) else None
        if not isinstance(version, str) or not version:
            version = MCP_PROTOCOL_VERSION
        with self._state_lock:
            if not self._closing and not self._closed.is_set():
                self._protocol_version = version

    @staticmethod
    def _read_http_error(error: urllib.error.HTTPError) -> str:
        try:
            raw = error.read(4096)
        except Exception:
            raw = b""
        if isinstance(raw, bytes):
            text = raw.decode("utf-8", "replace")
        else:
            text = str(raw or "")
        return " ".join(text.split())[:500]

    @staticmethod
    def _http_error_message(status: Any, reason: Any, detail: str) -> str:
        message = f"MCP HTTP 请求失败（HTTP {status}"
        if reason:
            message += f" {reason}"
        message += "）"
        if detail:
            message += f"：{detail}"
        return message

    def _open_post(self, message: dict[str, Any], timeout: float) -> Any:
        try:
            payload = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode(
                "utf-8"
            )
        except (TypeError, ValueError) as exc:
            raise _HttpError(f"MCP HTTP 请求序列化失败：{exc}") from exc
        headers = self._prepare_headers()
        request = urllib.request.Request(self._url, data=payload, headers=headers, method="POST")
        try:
            response = urllib.request.urlopen(request, timeout=timeout)
        except urllib.error.HTTPError as exc:
            # The session header is captured before status validation, like SDK.
            self._capture_response_headers(exc.headers)
            detail = self._read_http_error(exc)
            try:
                exc.close()
            except Exception:
                pass
            raise _HttpError(self._http_error_message(exc.code, exc.reason, detail)) from exc
        except TimeoutError as exc:
            raise _RequestTimeout("MCP HTTP 请求超时") from exc
        except urllib.error.URLError as exc:
            reason = getattr(exc, "reason", None)
            if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
                raise _RequestTimeout("MCP HTTP 请求超时") from exc
            if self._closed.is_set() or self._closing:
                raise _TransportClosed(self._close_error) from exc
            raise _HttpError(f"MCP HTTP 连接失败：{reason}") from exc
        except Exception as exc:
            if self._closed.is_set() or self._closing:
                raise _TransportClosed(self._close_error) from exc
            raise _HttpError(f"MCP HTTP 请求失败：{exc}") from exc
        self._capture_response_headers(getattr(response, "headers", None))
        with self._state_lock:
            if self._closing or self._closed.is_set():
                try:
                    response.close()
                except Exception:
                    pass
                raise _TransportClosed(self._close_error)
            self._active_responses.append(response)
        return response

    @contextlib.contextmanager
    def _post(self, message: dict[str, Any], timeout: float):
        response = self._open_post(message, timeout)
        try:
            yield response
        finally:
            with self._state_lock:
                try:
                    self._active_responses.remove(response)
                except ValueError:
                    pass
            try:
                response.close()
            except Exception:
                pass

    def notify(self, method: str, params: Any = None) -> None:
        message: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        try:
            with self._post(message, self._notify_timeout) as response:
                status = _response_status(response)
                # 202 Accepted (and 2xx generally) is the whole response for a
                # notification; no JSON-RPC result is expected or parsed.
                if status is not None and not 200 <= int(status) < 300:
                    raise _HttpError(f"MCP HTTP 通知失败（HTTP {status}）")
        except (_RequestTimeout, _TransportClosed, _HttpError):
            raise
        except TimeoutError as exc:
            raise _RequestTimeout("MCP HTTP 请求超时") from exc
        except Exception as exc:
            if self._closed.is_set() or self._closing:
                raise _TransportClosed(self._close_error) from exc
            raise _HttpError(f"MCP HTTP 通知失败：{exc}") from exc

    @staticmethod
    def _extract_rpc_response(payload: Any, request_id: int) -> tuple[bool, Any]:
        messages = payload if isinstance(payload, list) else [payload]
        for message in messages:
            if not isinstance(message, dict):
                continue
            if "result" not in message and "error" not in message:
                # A notification or server-initiated request is not our reply.
                continue
            response_id = message.get("id")
            matched = response_id == request_id
            if not matched and isinstance(response_id, str):
                try:
                    matched = int(response_id) == request_id
                except ValueError:
                    matched = False
            if not matched:
                continue
            if "error" in message:
                error = message.get("error")
                if isinstance(error, dict):
                    raise _RpcError(
                        error.get("code"), error.get("message"), error.get("data")
                    )
                raise _RpcError(None, error if error is not None else "MCP 请求失败")
            return True, message.get("result")
        return False, None

    @staticmethod
    def _set_response_timeout(response: Any, deadline: float) -> None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _RequestTimeout("MCP HTTP 请求超时")
        try:
            # CPython's HTTPResponse socket; best-effort so alternate builds
            # still get the original urlopen timeout and deadline checks.
            sock = response.fp.raw._sock
            if sock is not None:
                sock.settimeout(remaining)
        except Exception:
            pass

    def _consume_sse_event(self, data_lines: list[str], request_id: int) -> tuple[bool, Any]:
        data = "\n".join(data_lines)
        if not data.strip():
            return False, None
        try:
            payload = json.loads(data)
        except Exception as exc:
            raise _HttpError(f"MCP HTTP SSE 数据不是有效 JSON：{exc}") from exc
        return self._extract_rpc_response(payload, request_id)

    def _read_sse_response(self, response: Any, request_id: int, deadline: float) -> Any:
        data_lines: list[str] = []
        while True:
            self._set_response_timeout(response, deadline)
            try:
                raw_line = response.readline()
            except TimeoutError as exc:
                raise _RequestTimeout("MCP HTTP 请求超时") from exc
            except Exception as exc:
                if self._closed.is_set() or self._closing:
                    raise _TransportClosed(self._close_error) from exc
                raise _HttpError(f"MCP HTTP SSE 读取失败：{exc}") from exc
            if not raw_line:
                if data_lines:
                    found, result = self._consume_sse_event(data_lines, request_id)
                    if found:
                        return result
                break
            line = raw_line.rstrip(b"\r\n")
            if line == b"":
                if not data_lines:
                    continue
                found, result = self._consume_sse_event(data_lines, request_id)
                data_lines.clear()
                if found:
                    return result
                continue
            try:
                text = line.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise _HttpError(f"MCP HTTP SSE 数据不是有效的 UTF-8：{exc}") from exc
            if text.startswith("\ufeff"):
                text = text[1:]
            if text.startswith(":"):
                # SSE comment / keepalive.
                continue
            field, separator, value = text.partition(":")
            if not separator:
                value = ""
            elif value.startswith(" "):
                value = value[1:]
            if field == "data":
                data_lines.append(value)
            # event, id and retry fields do not affect our JSON-RPC data.
        raise _HttpError("MCP HTTP SSE 响应在返回 JSON-RPC 结果前结束")

    def request(self, method: str, params: Any, timeout: float) -> Any:
        deadline = time.monotonic() + float(timeout)
        with self._state_lock:
            if self._closing or self._closed.is_set():
                raise _TransportClosed(self._close_error)
            request_id = self._next_id
            self._next_id += 1
        message = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        try:
            with self._post(message, timeout) as response:
                status = _response_status(response)
                if status is not None and not 200 <= int(status) < 300:
                    raise _HttpError(f"MCP HTTP 请求失败（HTTP {status}）")
                response_headers = getattr(response, "headers", None)
                media_type = _media_type(
                    response_headers.get("Content-Type")
                    if response_headers is not None
                    else None
                )
                if media_type == "text/event-stream":
                    result = self._read_sse_response(response, request_id, deadline)
                elif media_type == "application/json":
                    self._set_response_timeout(response, deadline)
                    try:
                        raw = response.read()
                    except TimeoutError as exc:
                        raise _RequestTimeout("MCP HTTP 请求超时") from exc
                    payload = json.loads(raw.decode("utf-8-sig"))
                    found, result = self._extract_rpc_response(payload, request_id)
                    if not found:
                        raise _HttpError("MCP HTTP JSON 响应中没有匹配的 JSON-RPC 结果")
                else:
                    raise _HttpError(
                        f"MCP HTTP 响应 Content-Type 不受支持：{media_type or '缺失'}"
                    )
                if method == "initialize":
                    self._set_protocol_version(result)
                return result
        except (_RequestTimeout, _RpcError, _TransportClosed, _HttpError):
            raise
        except TimeoutError as exc:
            raise _RequestTimeout("MCP HTTP 请求超时") from exc
        except UnicodeDecodeError as exc:
            raise _HttpError(f"MCP HTTP 响应不是有效的 UTF-8：{exc}") from exc
        except json.JSONDecodeError as exc:
            raise _HttpError(f"MCP HTTP 返回无效的 JSON：{exc}") from exc
        except Exception as exc:
            if self._closed.is_set() or self._closing:
                raise _TransportClosed(self._close_error) from exc
            raise _HttpError(f"MCP HTTP 响应读取失败：{exc}") from exc


class _SseConnection:
    """Legacy MCP HTTP+SSE transport with a background GET-stream reader.

    A GET request opens the SSE stream and waits for an ``endpoint`` event.
    JSON-RPC messages are POSTed to that resolved endpoint; their responses
    arrive asynchronously as ``message`` events on the GET stream.
    """

    def __init__(
        self,
        url: str,
        connect_timeout: float = CONNECT_TIMEOUT_SECONDS,
        on_closed=None,
    ) -> None:
        if not isinstance(url, str) or not url.strip():
            raise ValueError("MCP SSE endpoint URL is required")
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
            raise ValueError(f"MCP SSE endpoint must be an http(s) URL: {url!r}")
        self._url = url
        self._connect_timeout = float(connect_timeout)
        self._on_closed = on_closed
        self._pending: dict[int, _Pending] = {}
        self._pending_lock = threading.Lock()
        self._state_lock = threading.RLock()
        self._next_id = 1
        self._endpoint: str | None = None
        self._protocol_version: str | None = None
        self._ready = threading.Event()
        self._closed = threading.Event()
        self._closing = threading.Event()
        self._close_error = "MCP SSE 连接已关闭"
        self._response: Any = None
        self._reader_thread: threading.Thread | None = None

    @staticmethod
    def _origin(parts: urllib.parse.SplitResult) -> tuple[str, str, int]:
        scheme = parts.scheme.lower()
        port = parts.port
        if port is None:
            port = 443 if scheme == "https" else 80
        return scheme, (parts.hostname or "").lower(), port

    def _resolve_endpoint(self, data: str) -> str:
        raw = data.strip()
        if not raw:
            raise _HttpError("MCP SSE endpoint 事件为空")
        try:
            endpoint = urllib.parse.urljoin(self._url, raw)
            base_parts = urllib.parse.urlsplit(self._url)
            endpoint_parts = urllib.parse.urlsplit(endpoint)
            if endpoint_parts.scheme.lower() not in ("http", "https") or not endpoint_parts.netloc:
                raise _HttpError(f"MCP SSE endpoint 不是 http(s) URL：{endpoint!r}")
            if self._origin(endpoint_parts) != self._origin(base_parts):
                raise _HttpError(f"MCP SSE endpoint 与连接不同源：{endpoint}")
        except _HttpError:
            raise
        except ValueError as exc:
            raise _HttpError(f"MCP SSE endpoint 无效：{exc}") from exc
        return endpoint

    @staticmethod
    def _read_sse_event(
        response: Any, deadline: float | None = None
    ) -> tuple[str, str] | None:
        """Read one SSE event; deadline=None leaves the socket blocking forever."""
        event_type = ""
        data_lines: list[str] = []
        while True:
            if deadline is not None:
                _HttpConnection._set_response_timeout(response, deadline)
            raw_line = response.readline()
            if not raw_line:
                if data_lines:
                    return event_type or "message", "\n".join(data_lines)
                return None
            line = raw_line.rstrip(b"\r\n")
            if line == b"":
                if not data_lines:
                    event_type = ""
                    continue
                return event_type or "message", "\n".join(data_lines)
            try:
                text = line.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise _HttpError(f"MCP SSE 数据不是有效的 UTF-8：{exc}") from exc
            if text.startswith("\ufeff"):
                text = text[1:]
            if text.startswith(":"):
                continue
            field, separator, value = text.partition(":")
            if not separator:
                value = ""
            elif value.startswith(" "):
                value = value[1:]
            if field == "data":
                data_lines.append(value)
            elif field == "event":
                event_type = value

    def _dispatch_sse_message(self, data: str) -> None:
        try:
            payload = json.loads(data)
        except Exception:
            # Like EventSource.onmessage's JSON/schema error handler: report
            # nothing and keep the stream alive for later messages.
            return
        messages = payload if isinstance(payload, list) else [payload]
        for message in messages:
            if not isinstance(message, dict):
                continue
            if "result" not in message and "error" not in message:
                continue
            response_id = message.get("id")
            with self._pending_lock:
                pending = self._pending.pop(response_id, None)
                if pending is None and isinstance(response_id, str):
                    try:
                        pending = self._pending.pop(int(response_id), None)
                    except ValueError:
                        pending = None
                if pending is None:
                    continue
                try:
                    if "error" in message:
                        error = message.get("error")
                        if isinstance(error, dict):
                            pending.error = _RpcError(
                                error.get("code"), error.get("message"), error.get("data")
                            )
                        else:
                            pending.error = _RpcError(
                                None, error if error is not None else "MCP 请求失败"
                            )
                    else:
                        pending.result = message.get("result")
                except Exception as exc:
                    pending.error = _RpcError(None, f"MCP 返回了无效的响应：{exc}")
                finally:
                    pending.event.set()

    def _mark_closed(self, message: str) -> None:
        with self._pending_lock:
            if self._closed.is_set():
                return
            self._closed.set()
            self._close_error = message or "MCP SSE 连接已关闭"
            pending_items = list(self._pending.values())
            self._pending.clear()
            for pending in pending_items:
                pending.error = _TransportClosed(self._close_error)
            for pending in pending_items:
                pending.event.set()
            # Wake a request waiting for the endpoint/connection; it checks
            # _closed first and reports the real failure instead of a timeout.
            self._ready.set()
        if not self._closing.is_set() and self._on_closed is not None:
            try:
                self._on_closed(self, self._close_error)
            except Exception:
                pass

    def _close_active_response(self) -> None:
        with self._state_lock:
            response = self._response
            self._response = None
        if response is not None:
            try:
                response.close()
            except Exception:
                pass

    def start_reader(self) -> None:
        deadline = time.monotonic() + self._connect_timeout
        request = urllib.request.Request(
            self._url,
            headers={"Accept": "text/event-stream", "Cache-Control": "no-cache"},
            method="GET",
        )
        try:
            response = urllib.request.urlopen(request, timeout=self._connect_timeout)
        except urllib.error.HTTPError as exc:
            detail = _HttpConnection._read_http_error(exc)
            try:
                exc.close()
            except Exception:
                pass
            raise _HttpError(
                _HttpConnection._http_error_message(exc.code, exc.reason, detail)
            ) from exc
        except TimeoutError as exc:
            raise _RequestTimeout("MCP 连接超时") from exc
        except urllib.error.URLError as exc:
            reason = getattr(exc, "reason", None)
            if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
                raise _RequestTimeout("MCP 连接超时") from exc
            raise _HttpError(f"MCP SSE 连接失败：{reason}") from exc
        except Exception as exc:
            raise _HttpError(f"MCP SSE 连接失败：{exc}") from exc

        with self._state_lock:
            if self._closing.is_set() or self._closed.is_set():
                try:
                    response.close()
                except Exception:
                    pass
                raise _TransportClosed(self._close_error)
            self._response = response

        try:
            status = _response_status(response)
            if status is not None and not 200 <= int(status) < 300:
                raise _HttpError(f"MCP SSE 连接失败（HTTP {status}）")
            response_headers = getattr(response, "headers", None)
            media_type = _media_type(
                response_headers.get("Content-Type")
                if response_headers is not None
                else None
            )
            if media_type != "text/event-stream":
                raise _HttpError(
                    f"MCP SSE 响应 Content-Type 不受支持：{media_type or '缺失'}"
                )

            while True:
                event = self._read_sse_event(response, deadline)
                if event is None:
                    raise _TransportClosed("MCP SSE 连接在返回 endpoint 事件前关闭")
                event_type, data = event
                if event_type == "endpoint":
                    endpoint = self._resolve_endpoint(data)
                    with self._state_lock:
                        if self._closing.is_set() or self._closed.is_set():
                            raise _TransportClosed(self._close_error)
                        self._endpoint = endpoint
                        self._ready.set()
                    break
                if event_type == "message":
                    self._dispatch_sse_message(data)
                # Unknown named events are ignored, like EventSource listeners
                # that only subscribe to endpoint/message.

            # After the handshake the stream is long-lived: an idle SSE session
            # must not be mistaken for a timed-out request.
            try:
                sock = response.fp.raw._sock
                if sock is not None:
                    sock.settimeout(None)
            except Exception:
                pass
            reader = threading.Thread(
                target=self._reader_loop,
                name="mcp-sse-reader",
                daemon=True,
            )
            with self._state_lock:
                if self._closing.is_set() or self._closed.is_set():
                    raise _TransportClosed(self._close_error)
                self._reader_thread = reader
            reader.start()
        except Exception as exc:
            timed_out = isinstance(exc, (TimeoutError, _RequestTimeout))
            message = "MCP 连接超时" if timed_out else _safe_message(exc, "MCP SSE 连接失败")
            self._mark_closed(message)
            self._close_active_response()
            if timed_out:
                raise _RequestTimeout("MCP 连接超时") from exc
            raise

    def _reader_loop(self) -> None:
        reason = "MCP SSE 连接已关闭"
        response = self._response
        try:
            while not self._closing.is_set():
                event = self._read_sse_event(response)
                if event is None:
                    reason = "MCP SSE 连接已关闭"
                    break
                event_type, data = event
                if event_type == "endpoint":
                    try:
                        endpoint = self._resolve_endpoint(data)
                    except Exception as exc:
                        reason = _safe_message(exc, "MCP SSE endpoint 无效")
                        break
                    with self._state_lock:
                        if self._closing.is_set():
                            break
                        self._endpoint = endpoint
                elif event_type == "message":
                    self._dispatch_sse_message(data)
        except Exception as exc:
            if self._closing.is_set():
                reason = self._close_error
            elif isinstance(exc, TimeoutError):
                reason = "MCP SSE 连接超时"
            else:
                reason = f"MCP SSE 读取失败：{exc}"
        finally:
            self._mark_closed(reason)
            self._close_active_response()

    def _set_protocol_version(self, result: Any) -> None:
        version = result.get("protocolVersion") if isinstance(result, dict) else None
        if not isinstance(version, str) or not version:
            version = MCP_PROTOCOL_VERSION
        with self._state_lock:
            if not self._closing.is_set() and not self._closed.is_set():
                self._protocol_version = version

    def _wait_ready(self, deadline: float, timeout_message: str) -> str:
        remaining = deadline - time.monotonic()
        if remaining > 0:
            self._ready.wait(remaining)
        with self._state_lock:
            if self._closing.is_set() or self._closed.is_set():
                raise _TransportClosed(self._close_error)
            if not self._ready.is_set() or not self._endpoint:
                raise _RequestTimeout(timeout_message)
            return self._endpoint

    def _post_json(self, message: dict[str, Any], deadline: float) -> None:
        with self._state_lock:
            if self._closing.is_set() or self._closed.is_set():
                raise _TransportClosed(self._close_error)
            endpoint = self._endpoint
            if not endpoint:
                raise _TransportClosed("MCP SSE endpoint 尚未就绪")
            headers = {"Content-Type": "application/json"}
            if self._protocol_version:
                headers["MCP-Protocol-Version"] = self._protocol_version
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _RequestTimeout("MCP HTTP 请求超时")
        try:
            payload = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode(
                "utf-8"
            )
        except (TypeError, ValueError) as exc:
            raise _HttpError(f"MCP SSE POST 请求序列化失败：{exc}") from exc
        request = urllib.request.Request(
            endpoint, data=payload, headers=headers, method="POST"
        )
        try:
            response = urllib.request.urlopen(request, timeout=remaining)
        except urllib.error.HTTPError as exc:
            detail = _HttpConnection._read_http_error(exc)
            try:
                exc.close()
            except Exception:
                pass
            message_text = _HttpConnection._http_error_message(
                exc.code, exc.reason, detail
            ).replace("MCP HTTP 请求失败", "MCP SSE POST 失败", 1)
            raise _HttpError(message_text) from exc
        except TimeoutError as exc:
            raise _RequestTimeout("MCP HTTP 请求超时") from exc
        except urllib.error.URLError as exc:
            reason = getattr(exc, "reason", None)
            if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
                raise _RequestTimeout("MCP HTTP 请求超时") from exc
            if self._closed.is_set() or self._closing.is_set():
                raise _TransportClosed(self._close_error) from exc
            raise _HttpError(f"MCP SSE POST 连接失败：{reason}") from exc
        except Exception as exc:
            if self._closed.is_set() or self._closing.is_set():
                raise _TransportClosed(self._close_error) from exc
            raise _HttpError(f"MCP SSE POST 失败：{exc}") from exc
        try:
            status = _response_status(response)
            if status is not None and not 200 <= int(status) < 300:
                raise _HttpError(f"MCP SSE POST 失败（HTTP {status}）")
            # Like SSEClientTransport.send(), the POST response body is ignored;
            # the JSON-RPC result arrives on the GET SSE stream.
        finally:
            try:
                response.close()
            except Exception:
                pass

    def request(self, method: str, params: Any, timeout: float) -> Any:
        deadline = time.monotonic() + float(timeout)
        self._wait_ready(deadline, "MCP 请求超时")
        pending = _Pending()
        with self._pending_lock:
            if self._closed.is_set() or self._closing.is_set():
                raise _TransportClosed(self._close_error)
            request_id = self._next_id
            self._next_id += 1
            self._pending[request_id] = pending
        message = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        try:
            self._post_json(message, deadline)
        except Exception:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise
        remaining = max(0.0, deadline - time.monotonic())
        if not pending.event.wait(remaining):
            with self._pending_lock:
                still_pending = self._pending.pop(request_id, None) is not None
            if still_pending:
                raise _RequestTimeout("MCP 请求超时")
            pending.event.wait()
        if pending.error is not None:
            raise pending.error
        result = pending.result
        if method == "initialize":
            self._set_protocol_version(result)
        return result

    def notify(self, method: str, params: Any = None) -> None:
        deadline = time.monotonic() + self._connect_timeout
        self._wait_ready(deadline, "MCP 连接超时")
        message: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        self._post_json(message, deadline)

    def close(self) -> None:
        self._closing.set()
        self._mark_closed("MCP SSE 连接已关闭")
        self._close_active_response()
        reader = self._reader_thread
        if (
            reader is not None
            and reader is not threading.current_thread()
            and reader.is_alive()
        ):
            reader.join(timeout=2.0)


_TransportConnection = _Connection | _HttpConnection | _SseConnection


class _Record:
    __slots__ = ("server", "status", "tools", "error", "conn")

    def __init__(self, server: dict[str, Any]) -> None:
        self.server = server
        self.status = "connecting"
        self.tools: list[dict[str, Any]] = []
        self.error: str | None = None
        self.conn: _TransportConnection | None = None


class McpManager:
    """Synchronous MCP connection manager mirroring the TS McpManager API."""

    def __init__(
        self,
        connect_timeout: float | None = None,
        list_timeout: float | None = None,
        call_timeout: float | None = None,
    ) -> None:
        self._connections: dict[str, _Record] = {}
        self._lock = threading.RLock()
        # Timeouts are in seconds, matching the TS manager's 60s / 30s / 90s
        # limits.  They remain mutable to make failure tests fast and local.
        self.connect_timeout = (
            CONNECT_TIMEOUT_SECONDS if connect_timeout is None else float(connect_timeout)
        )
        self.list_timeout = LIST_TIMEOUT_SECONDS if list_timeout is None else float(list_timeout)
        self.call_timeout = CALL_TIMEOUT_SECONDS if call_timeout is None else float(call_timeout)
        atexit.register(self.disconnect_all)

    def __enter__(self) -> "McpManager":
        return self

    def __exit__(self, exc_type, exc, traceback) -> None:
        self.disconnect_all()

    def connect(self, server: dict[str, Any]) -> dict[str, Any]:
        normalised = _normalise_server(server)
        transport = normalised["transport"]
        if transport not in ("stdio", "http", "sse"):
            raise McpUnsupportedTransportError(
                f"Unsupported MCP transport {transport!r}: Python McpManager supports "
                "'stdio', Streamable HTTP ('http'), and legacy HTTP+SSE ('sse')."
            )

        server_id = normalised["id"]
        record = _Record(normalised)
        with self._lock:
            previous = self._connections.get(server_id)
            self._connections[server_id] = record
            old_connection = self._retire_locked(previous) if previous is not None else None
        if old_connection is not None:
            old_connection.close()

        connection: _TransportConnection | None = None
        try:
            connection = self._open_connection(normalised, record)
            with self._lock:
                current = (
                    self._connections.get(server_id) is record
                    and record.status == "connecting"
                )
                if current:
                    record.conn = connection
            if not current:
                connection.close()
                with self._lock:
                    return self._status_locked(record)

            try:
                connection.start_reader()
            except _RequestTimeout as exc:
                raise _RequestTimeout("MCP 连接超时") from exc
            try:
                initialised = connection.request(
                    "initialize",
                    {
                        "protocolVersion": MCP_PROTOCOL_VERSION,
                        "capabilities": {},
                        "clientInfo": {"name": "AI Workbench", "version": "0.7.0"},
                    },
                    self.connect_timeout,
                )
            except _RequestTimeout as exc:
                raise _RequestTimeout("MCP 连接超时") from exc
            if not isinstance(initialised, dict):
                raise RuntimeError("MCP 初始化响应格式无效")
            try:
                connection.notify("notifications/initialized")
            except _RequestTimeout as exc:
                raise _RequestTimeout("MCP 连接超时") from exc
            try:
                listed = connection.request("tools/list", {}, self.list_timeout)
            except _RequestTimeout as exc:
                raise _RequestTimeout("MCP 工具发现超时") from exc
            tools = self._build_tools(listed, normalised)

            with self._lock:
                if (
                    self._connections.get(server_id) is record
                    and record.status == "connecting"
                    and record.conn is connection
                ):
                    record.status = "connected"
                    record.tools = tools
                    record.error = None
                    return self._status_locked(record)
            # A newer connect() or disconnect() superseded this attempt.
            connection.close()
            with self._lock:
                return self._status_locked(record)
        except Exception as exc:
            message = _safe_message(exc)
            if connection is not None:
                connection.close()
            with self._lock:
                if self._connections.get(server_id) is record and record.status == "connecting":
                    record.status = "error"
                    record.error = message
                    record.tools = []
                if (
                    self._connections.get(server_id) is record
                    and record.status == "error"
                    and record.conn is connection
                ):
                    # The reader's close callback may have won the race with
                    # this catch; keep the more specific caught message.
                    record.error = message
                    record.conn = None
                return self._status_locked(record)

    def _open_connection(
        self, server: dict[str, Any], record: _Record
    ) -> _TransportConnection:
        if server["transport"] == "http":
            return _HttpConnection(server["command"], notify_timeout=self.connect_timeout)
        if server["transport"] == "sse":

            def on_closed(connection: _SseConnection, message: str) -> None:
                self._on_connection_closed(record, connection, message)

            return _SseConnection(
                server["command"],
                connect_timeout=self.connect_timeout,
                on_closed=on_closed,
            )
        return self._spawn(server, record)

    def _spawn(self, server: dict[str, Any], record: _Record) -> _Connection:
        command = server["command"]
        if os.name == "nt" and command == "npx":
            command = "npx.cmd"
        command_line = [command, *server["args"]]
        popen_kwargs: dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.DEVNULL,
            "env": _merged_environment(server["env"]),
        }
        if os.name == "nt":
            # Equivalent to the SDK's windowsHide: true.
            popen_kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        process = subprocess.Popen(command_line, **popen_kwargs)

        def on_closed(connection: _Connection, message: str) -> None:
            self._on_connection_closed(record, connection, message)

        return _Connection(process, on_closed)

    def _on_connection_closed(
        self, record: _Record, connection: _TransportConnection, message: str
    ) -> None:
        with self._lock:
            server_id = record.server["id"]
            if (
                self._connections.get(server_id) is record
                and record.conn is connection
                and record.status in ("connecting", "connected")
            ):
                record.status = "error"
                record.error = message or "MCP 连接失败"
                record.tools = []
                # Keep record.conn so disconnect()/atexit can reap the child.

    @staticmethod
    def _build_tools(listed: Any, server: dict[str, Any]) -> list[dict[str, Any]]:
        if not isinstance(listed, dict) or not isinstance(listed.get("tools", []), list):
            raise RuntimeError("MCP 工具列表格式无效")
        allowed_list = server["allowedTools"]
        allowed = set(allowed_list) if allowed_list else None
        tools: list[dict[str, Any]] = []
        for raw in listed.get("tools", []):
            if not isinstance(raw, dict) or not isinstance(raw.get("name"), str):
                raise RuntimeError("MCP 工具列表中包含无效工具")
            name = raw["name"]
            if allowed is not None and name not in allowed:
                continue
            annotations = raw.get("annotations")
            description = raw.get("description") or ""
            input_schema = raw.get("inputSchema")
            tools.append(
                {
                    "serverId": server["id"],
                    "serverName": server["name"],
                    "name": name,
                    "description": description if isinstance(description, str) else str(description),
                    "readOnly": bool(annotations.get("readOnlyHint"))
                    if isinstance(annotations, dict)
                    else False,
                    "inputSchema": copy.deepcopy(input_schema)
                    if input_schema is not None
                    else {"type": "object", "properties": {}},
                }
            )
        return tools

    @staticmethod
    def _retire_locked(record: _Record) -> _TransportConnection | None:
        connection = record.conn
        record.conn = None
        record.status = "disconnected"
        record.tools = []
        record.error = None
        return connection

    @staticmethod
    def _status_locked(record: _Record) -> dict[str, Any]:
        result: dict[str, Any] = {
            "serverId": record.server["id"],
            "serverName": record.server["name"],
            "status": record.status,
        }
        if record.error is not None:
            result["error"] = record.error
        result["tools"] = copy.deepcopy(record.tools)
        return result

    def disconnect(self, server_id: str) -> None:
        with self._lock:
            record = self._connections.get(str(server_id))
            if record is None:
                return
            connection = self._retire_locked(record)
        if connection is not None:
            connection.close()

    def disconnect_all(self) -> None:
        connections: list[_TransportConnection] = []
        with self._lock:
            for record in self._connections.values():
                connection = self._retire_locked(record)
                if connection is not None:
                    connections.append(connection)
        for connection in connections:
            connection.close()

    def list_statuses(self, servers: list[dict[str, Any]]) -> list[dict[str, Any]]:
        with self._lock:
            statuses: list[dict[str, Any]] = []
            for server in servers or []:
                server_id = str(server.get("id"))
                record = self._connections.get(server_id)
                if record is None:
                    statuses.append(
                        {
                            "serverId": server.get("id"),
                            "serverName": server.get("name") or "",
                            "status": "disconnected",
                            "tools": [],
                        }
                    )
                else:
                    statuses.append(self._status_locked(record))
            return statuses

    def list_connected_tools(self) -> list[dict[str, Any]]:
        with self._lock:
            tools: list[dict[str, Any]] = []
            for record in self._connections.values():
                if record.status == "connected" and record.server["enabled"]:
                    tools.extend(copy.deepcopy(record.tools))
            return tools

    def call_tool(self, server_id: str, tool_name: str, args: dict[str, Any]) -> str:
        server_key = str(server_id)
        with self._lock:
            record = self._connections.get(server_key)
            if (
                record is None
                or record.status != "connected"
                or record.conn is None
                or not record.server["enabled"]
            ):
                raise McpToolError(
                    "MCP_SERVER_UNAVAILABLE",
                    "MCP 服务本轮不可用（未连接或已停用），下一条消息可重试",
                    "next_turn",
                )
            allowed_list = record.server["allowedTools"]
            allowed = set(allowed_list) if allowed_list else None
            if allowed is not None and tool_name not in allowed:
                raise McpToolError(
                    "MCP_TOOL_NOT_ALLOWED",
                    "MCP 工具不在当前允许清单中，下一条消息可重试",
                    "next_turn",
                )
            if not any(tool["name"] == tool_name for tool in record.tools):
                raise McpToolError(
                    "MCP_TOOL_NOT_ALLOWED",
                    "MCP 工具不在当前允许清单中或已被移除，下一条消息可重试",
                    "next_turn",
                )
            connection = record.conn

        try:
            result = connection.request(
                "tools/call",
                {"name": tool_name, "arguments": {} if args is None else args},
                self.call_timeout,
            )
            return _tool_result_text(result)
        except _RequestTimeout as exc:
            raise McpToolError("MCP_TOOL_TIMEOUT", "MCP 工具调用超时", "next_turn") from exc
        except Exception as exc:
            message = str(exc)
            if not message:
                message = "MCP 工具调用失败"
            elif "超时" in message:
                raise McpToolError("MCP_TOOL_TIMEOUT", message, "next_turn") from exc
            raise McpToolError("MCP_TOOL_CALL_FAILED", message) from exc
