"""Workbench Python sidecar (v1 retrieval slice).

Standard-library only: JSON-lines RPC over stdio, reading the existing
workspace SQLite database. No network listener and no extra server is needed.
The retrieval store can later be swapped for Chroma/other ANN engines behind
the same two methods.
"""
import argparse
import copy
import datetime
import hashlib
import json
import math
import os
import pathlib
import re
import shutil
import sqlite3
import struct
import sys
import threading
import time
import uuid
from collections import Counter

import code_index
import delivery_spec
import delivery_templates
import document_export
import mcp_client
import memory_backend
import vault_fill_server
from workbench_domain import WorkbenchDomainMixin

DIM = 384
HOST_RESPONSE_LOCK = threading.Lock()
HOST_RESPONSE_WAITERS = {}


def resolve_host_response(params: dict) -> None:
    """Resolve a blocking Python→Electron host call (currently MCP tools)."""
    request_id = str((params or {}).get("requestId") or "")
    if not request_id:
        return
    with HOST_RESPONSE_LOCK:
        waiter = HOST_RESPONSE_WAITERS.get(request_id)
        if not waiter:
            return
        waiter["response"] = {key: value for key, value in params.items() if key != "requestId"}
        waiter["event"].set()


def tokens(text: str) -> list[str]:
    normalized = (text or "").lower()
    result: list[str] = re.findall(r"[a-z0-9_]+", normalized)
    for run in re.findall(r"[\u4e00-\u9fff]+", normalized):
        for i, ch in enumerate(run):
            result.append(ch)
            if i + 1 < len(run):
                result.append(run[i:i + 2])
            if i + 2 < len(run):
                result.append(run[i:i + 3])
    return result


def fnv1a(value: str) -> int:
    h = 0x811C9DC5
    for ch in value:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def embed(text: str) -> list[float]:
    vector = [0.0] * DIM
    for token in set(tokens(text)):
        unsigned = fnv1a(token)
        # Match the TypeScript implementation: Math.abs(signed 32-bit hash) % 384.
        signed = unsigned if unsigned < 0x80000000 else unsigned - 0x100000000
        vector[abs(signed) % DIM] += 1.0 if (signed & 1) == 0 else -1.0
    norm = math.sqrt(sum(v * v for v in vector)) or 1.0
    return [round(v / norm, 6) for v in vector]


def cosine(a: list[float], b: list[float]) -> float:
    n = min(len(a), len(b))
    dot = sum(a[i] * b[i] for i in range(n))
    na = math.sqrt(sum(a[i] * a[i] for i in range(n)))
    nb = math.sqrt(sum(b[i] * b[i] for i in range(n)))
    return dot / (na * nb) if na and nb else 0.0


def keyword_score(query_tokens: list[str], text: str) -> float:
    if not query_tokens:
        return 0.0
    hay = set(tokens(text))
    return len(set(query_tokens) & hay) / len(set(query_tokens))


def hybrid(query: str, text: str, vector: list[float] | None = None) -> float:
    q_tokens = tokens(query)
    kw = keyword_score(q_tokens, text)
    if vector is None:
        return kw
    return 0.65 * cosine(embed(query), vector) + 0.35 * kw


def chunk_document(content: str, max_chars: int = 620) -> list[str]:
    text = (content or "").replace("\r\n", "\n").strip()
    if not text:
        return []
    paragraphs = [part.strip() for part in re.split(r"\n{2,}", text) if part.strip()]
    chunks: list[str] = []
    current = ""
    for paragraph in paragraphs:
        if len(paragraph) > max_chars:
            if current:
                chunks.append(current)
                current = ""
            start = 0
            while start < len(paragraph):
                chunks.append(paragraph[start:start + max_chars])
                if start + max_chars >= len(paragraph):
                    break
                start += max_chars - 80
            continue
        if current and len(current) + len(paragraph) + 2 > max_chars:
            chunks.append(current)
            current = paragraph
        else:
            current = f"{current}\n\n{paragraph}" if current else paragraph
    if current:
        chunks.append(current)
    return chunks


def pack_vector(vector: list[float]) -> bytes:
    return struct.pack(f"<{DIM}f", *vector)


def unpack_vector(blob: bytes) -> list[float]:
    return list(struct.unpack(f"<{len(blob) // 4}f", blob))


class Store(WorkbenchDomainMixin):
    def __init__(self, db_path):
        self.db_path = db_path if isinstance(db_path, str) else ""
        self._semantic_bundle = None
        self._semantic_checked = False
        self._semantic_backend = None
        self._semantic_error = ""
        self.on_event = None
        if isinstance(db_path, sqlite3.Connection):
            self.db = db_path
        else:
            self.db = sqlite3.connect(db_path, timeout=5)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA busy_timeout = 5000")
        self._ensure_schema()

    def emit(self, event: str, payload=None) -> None:
        sink = getattr(self, "on_event", None)
        if sink:
            sink(event, payload if payload is not None else {})

    def agent_event_probe(self, event: str, payload=None) -> dict:
        """Transport diagnostic: emits one sidecar notification before responding."""
        self.emit(event or "agent:probe", payload or {})
        return {"emitted": True}

    def agent_tool_execute(self, name: str, args=None, context=None) -> dict:
        """Internal Agent runtime bridge to Python workbench tool executors."""
        import workbench_tools
        return {"result": workbench_tools.execute_workbench_tool(self, name, args or {}, context or {})}

    def _call_mcp_host(self, server_id, tool_name, args, session_id=None, turn_id=None):
        """Ask Electron's live McpManager to call a connected MCP tool.

        The sidecar stays the Agent loop owner; Electron only hosts long-lived
        SDK connections and answers this one request over the stdio bridge.
        """
        manager = getattr(self, "_python_mcp_manager", None)
        if manager is not None:
            try:
                local_status = manager.list_statuses([{"id": server_id, "name": ""}])[0]
                if local_status.get("status") == "connected":
                    try:
                        return {"ok": True, "result": manager.call_tool(server_id, tool_name, args or {})}
                    except mcp_client.McpToolError as error:
                        return {
                            "ok": False, "error": str(error), "errorCode": error.code,
                            **({"retryScope": error.retryScope} if getattr(error, "retryScope", None) else {}),
                        }
            except Exception:
                pass
        request_id = f"mcp-{uuid.uuid4().hex}"
        waiter = {"event": threading.Event(), "response": None}
        with HOST_RESPONSE_LOCK:
            HOST_RESPONSE_WAITERS[request_id] = waiter
        self.emit("agent:mcp_call", {
            "requestId": request_id, "sessionId": session_id or "", "turnId": turn_id or "",
            "serverId": server_id, "toolName": tool_name, "args": args or {},
        })
        try:
            if not waiter["event"].wait(95):
                return {"ok": False, "error": "MCP 工具调用超时", "errorCode": "MCP_TOOL_TIMEOUT", "retryScope": "next_turn"}
            return waiter["response"] or {"ok": False, "error": "MCP 工具调用失败", "errorCode": "MCP_TOOL_CALL_FAILED"}
        finally:
            with HOST_RESPONSE_LOCK:
                HOST_RESPONSE_WAITERS.pop(request_id, None)

    def _vault_host_decrypt(self, encrypted):
        request_id = f"vault-{uuid.uuid4().hex}"
        waiter = {"event": threading.Event(), "response": None}
        with HOST_RESPONSE_LOCK:
            HOST_RESPONSE_WAITERS[request_id] = waiter
        self.emit("vault:decrypt", {"requestId": request_id, "encrypted": encrypted})
        try:
            if not waiter["event"].wait(15):
                raise RuntimeError("密码解密超时")
            response = waiter["response"] or {}
            if response.get("ok") and isinstance(response.get("password"), str):
                return response["password"]
            raise RuntimeError(response.get("error") or "密码解密失败")
        finally:
            with HOST_RESPONSE_LOCK:
                HOST_RESPONSE_WAITERS.pop(request_id, None)

    def _agent_run_messages(self, params: dict, messages: list) -> dict:
        import agent_loop
        import tool_catalog
        import workbench_tools
        state = params.get("state") or {}
        runtime = params.get("runtime") or {}
        resume = params.get("resume") or {}
        saved = resume.get("state") or {}
        mode = state.get("mode") or saved.get("mode") or params.get("mode")
        write_requested = params.get("allowWrite") is True and mode in (None, "execute")
        allowed = params.get("allowedTools")
        if isinstance(allowed, list):
            allowed_set = {str(name) for name in allowed}
            tools = [tool for tool in workbench_tools.WORKBENCH_TOOLS if tool["name"] in allowed_set]
        elif write_requested:
            tools = workbench_tools.WORKBENCH_TOOLS
        else:
            tools = workbench_tools.read_only_workbench_tools()
        mcp_tools = []
        for tool in params.get("mcpTools") or []:
            if not isinstance(tool, dict) or not tool.get("serverId") or not tool.get("name"):
                continue
            mcp_tools.append({
                **tool,
                "modelName": tool.get("modelName") or tool_catalog.mcp_model_tool_name(tool.get("serverId"), tool.get("name")),
                "description": tool.get("description") or "",
                "inputSchema": tool.get("inputSchema") or {"type": "object", "properties": {}},
            })
        catalog = tool_catalog.build_agent_tool_catalog(workbench_tools.workbench_tool_definitions(tools), mcp_tools)
        if isinstance(saved.get("catalog"), dict) and saved["catalog"].get("definitions"):
            catalog = saved["catalog"]
        mcp_routes = catalog.get("routes") or {}
        mcp_blocked = {
            entry.get("key"): {
                "code": entry.get("code", "MCP_SERVER_UNAVAILABLE"), "message": entry.get("message", ""),
                "retryScope": entry.get("retryScope", "next_turn"),
            }
            for entry in (saved.get("mcpBlocked") or []) if isinstance(entry, dict) and entry.get("key")
        }
        turn_id = params.get("turnId")
        session_id = params.get("sessionId")
        project_id = state.get("projectId") or saved.get("projectId") or params.get("projectId") or ""
        def emit(kind, payload):
            data = dict(payload)
            if turn_id is not None:
                data["turnId"] = turn_id
            if session_id is not None:
                data["sessionId"] = session_id
            self.emit(kind, data)
        tool_meta = {tool["name"]: tool for tool in workbench_tools.WORKBENCH_TOOLS}
        def pause_for(name, args, call_id):
            meta = tool_meta.get(name) or {}
            if (name in {tool["name"] for tool in catalog["definitions"]}
                    and meta.get("write") and meta.get("confirmation") == "P0"):
                summary = json.dumps(args or {}, ensure_ascii=False, separators=(",", ":"))
                if len(summary) > 180:
                    summary = summary[:180] + "…"
                return {
                    "kind": "workbench", "name": name, "title": f"P0 操作：{name}",
                    "description": summary, "args": args or {}, "risk": "P0", "toolCallId": call_id
                }
            route = mcp_routes.get(name)
            if route and route.get("readOnly") is False and mode in (None, "execute"):
                summary = json.dumps(args or {}, ensure_ascii=False, separators=(",", ":"))
                if len(summary) > 180:
                    summary = summary[:180] + "…"
                return {
                    "kind": "mcp", "name": name,
                    "title": f"P0 操作：执行 MCP {route.get('serverName', '')} / {route.get('toolName', '')}",
                    "description": summary, "args": args or {}, "serverId": route.get("serverId"),
                    "toolName": route.get("toolName"), "risk": "P0", "toolCallId": call_id
                }
            return None
        def on_transcript(transcript):
            if session_id:
                self.set_session_transcript(session_id, transcript)
        def on_model_request(record):
            if project_id:
                self.record_model_request_usage(project_id, session_id, record)
        def on_transcript_archive(payload):
            if session_id:
                self.archive_transcript(session_id, payload)
        options = {
            "maxIterations": params.get("maxIterations"),
            "onToken": lambda text: emit("agent:token", {"text": text}),
            "onStatus": lambda text: emit("agent:status", {"text": text}),
            "onTool": lambda name, status: emit("agent:tool", {"name": name, "status": status}),
            "shouldStop": (lambda: (getattr(self, "cancel_event", None) is not None and self.cancel_event.is_set())),
            "pauseFor": pause_for,
            "onTranscript": on_transcript,
            "onModelRequest": on_model_request,
            "onTranscriptArchive": on_transcript_archive,
            "spillToolOutput": (self.spill_tool_output if self._workspace_path else None),
            "runtimeContextLayers": saved.get("runtimeContextLayers") or runtime.get("runtimeContextLayers") or [],
            "toolCatalog": catalog,
            "mode": mode,
            "state": state,
            "_runtime": {"iteration": 0},
        }
        if params.get("resume"):
            options["resume"] = resume
        allowed_names = {tool["name"] for tool in catalog["definitions"]}
        allowed_meta = {tool["name"]: tool for tool in workbench_tools.WORKBENCH_TOOLS}
        context_requirement_id = saved.get("contextRequirementId") or runtime.get("contextRequirementId")
        def execute_catalog_tool(name, args):
            if name not in allowed_names:
                return json.dumps({"ok": False, "error": f"工具不在本轮冻结目录中：{name}"}, ensure_ascii=False)
            meta = allowed_meta.get(name) or {}
            if meta.get("write") and mode not in (None, "execute"):
                return json.dumps({"ok": False, "error": "计划模式与问答模式禁止写入操作"}, ensure_ascii=False)
            route = mcp_routes.get(name)
            runtime_state = options.get("_runtime") or {}
            if not meta and route:
                read_only = route.get("readOnly") is True
                if not read_only and mode not in (None, "execute"):
                    return json.dumps({"ok": False, "error": "计划模式与问答模式禁止写入 MCP 工具"}, ensure_ascii=False)
                server_id = str(route.get("serverId") or "")
                tool_name = str(route.get("toolName") or "")
                server_key = f"server:{server_id}"
                tool_key = f"tool:{server_id}:{tool_name}"
                blocked = mcp_blocked.get(server_key) or mcp_blocked.get(tool_key)
                if blocked:
                    content = json.dumps({
                        "ok": False, "error": blocked["message"], "errorCode": blocked["code"],
                        "retryScope": blocked.get("retryScope", "next_turn"),
                    }, ensure_ascii=False)
                    try:
                        self.append_mcp_audit(project_id, server_id, route.get("serverName") or "MCP", tool_name, args, content, {
                            "sessionId": session_id, "turnId": turn_id, "step": runtime_state.get("iteration", 0),
                            "toolCallId": runtime_state.get("toolCallId", ""), "status": "blocked",
                            "errorCode": blocked["code"],
                        })
                    except Exception:
                        pass
                    return content
                response = self._call_mcp_host(server_id, tool_name, args, session_id, turn_id)
                if response.get("ok"):
                    result = response.get("result") or ""
                    try:
                        self.append_mcp_audit(
                            project_id, server_id, route.get("serverName") or "MCP", tool_name, args, str(result), {
                                "sessionId": session_id, "turnId": turn_id, "step": runtime_state.get("iteration", 0),
                                "toolCallId": runtime_state.get("toolCallId", ""), "status": "ok",
                            },
                        )
                    except Exception:
                        pass
                    return json.dumps({"ok": True, "result": result}, ensure_ascii=False)
                code = response.get("errorCode") or "MCP_TOOL_CALL_FAILED"
                message = response.get("error") or "MCP 工具调用失败"
                retry_scope = response.get("retryScope")
                if code in ("MCP_SERVER_UNAVAILABLE", "MCP_TOOL_NOT_ALLOWED"):
                    block_key = server_key if code == "MCP_SERVER_UNAVAILABLE" else tool_key
                    mcp_blocked[block_key] = {
                        "code": code, "message": f"{message}（本轮已标记为不可用；下一条消息可重试）",
                        "retryScope": "next_turn",
                    }
                payload = {"ok": False, "error": message, "errorCode": code}
                if retry_scope:
                    payload["retryScope"] = retry_scope
                content = json.dumps(payload, ensure_ascii=False)
                try:
                    self.append_mcp_audit(project_id, server_id, route.get("serverName") or "MCP", tool_name, args, content, {
                        "sessionId": session_id, "turnId": turn_id, "step": runtime_state.get("iteration", 0),
                        "toolCallId": runtime_state.get("toolCallId", ""), "status": "error", "errorCode": code,
                    })
                except Exception:
                    pass
                return content
            try:
                context = {"requirementId": context_requirement_id}
                result = self.agent_tool_execute(name, args, context)["result"]
                if meta.get("write") and project_id:
                    try:
                        self.reindex_knowledge(project_id)
                    except Exception:
                        pass
                    try:
                        self.append_mcp_audit(
                            project_id, "workbench", "AI 工作台", name, args, json.dumps(result, ensure_ascii=False),
                            {"sessionId": session_id, "turnId": turn_id,
                             "step": runtime_state.get("iteration", 0), "toolCallId": runtime_state.get("toolCallId", ""), "status": "ok"},
                        )
                    except Exception:
                        pass
                return json.dumps({"ok": True, "status": "done", "result": result}, ensure_ascii=False)
            except Exception as exc:
                if meta.get("write") and project_id:
                    try:
                        self.append_mcp_audit(
                            project_id, "workbench", "AI 工作台", name, args, str(exc),
                            {"sessionId": session_id, "turnId": turn_id,
                             "step": runtime_state.get("iteration", 0), "toolCallId": runtime_state.get("toolCallId", ""), "status": "error",
                             "errorCode": "WORKBENCH_TOOL_FAILED"},
                        )
                    except Exception:
                        pass
                return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)
        result = agent_loop.run_tool_loop(
            params.get("config") or {}, params.get("apiKey"), messages, catalog["definitions"],
            execute_catalog_tool, options
        )
        return {
            "result": result,
            "catalog": catalog,
            "mcpBlocked": [{"key": key, **value} for key, value in mcp_blocked.items()],
        }

    def agent_run_loop(self, params: dict) -> dict:
        """Run a provider/tool loop in Python on an explicit message list.

        The default catalog exposes read-only workbench tools; callers can
        narrow via allowedTools or opt into execute writes with allowWrite.
        """
        return self._agent_run_messages(params, copy.deepcopy(params.get("messages") or []))

    def agent_run_context(self, params: dict) -> dict:
        """Assemble append-only Agent messages from state/runtime, then run the loop."""
        import agent_context
        import flowrag
        state = dict(params.get("state") or {})
        state.setdefault("input", params.get("input") or "")
        if not state.get("flowText"):
            flow = flowrag.retrieve_flow_path(params.get("flowCards") or [], state.get("input", ""))
            state["flowText"] = flow["path"] if flow else ""
        runtime = dict(params.get("runtime") or {})
        runtime.setdefault("store", self)
        runtime["runtimeContextLayers"] = agent_context.build_runtime_context_layers(state, runtime)
        messages = agent_context.initial_append_only_messages(state, runtime, state.get("input", ""))
        # The new user turn is a safe commit point: even if the first provider
        # request fails, the next attempt keeps this prefix.
        if params.get("sessionId"):
            self.set_session_transcript(params["sessionId"], messages)
        run_params = dict(params)
        run_params["runtime"] = runtime
        run_params["state"] = state
        result = self._agent_run_messages(run_params, messages)
        if result.get("result", {}).get("stoppedReason") == "paused":
            partial = result["result"].get("paused") or {}
            result["pendingActions"] = partial.get("pendingActions") or []
            citations = [hit.get("documentTitle", "") for hit in (runtime.get("knowledge") or [])]
            runtime_layers = runtime.get("runtimeContextLayers") or agent_context.build_runtime_context_layers(state, runtime)
            result["pausedState"] = {
                "runtime": "python",
                "turnId": params.get("turnId") or "", "mode": state.get("mode", ""),
                "projectId": state.get("projectId") or params.get("projectId") or "",
                "messages": result["result"].get("messages") or [],
                "toolOrder": partial.get("toolOrder") or [],
                "completedResults": partial.get("completedResults") or [],
                "iterations": partial.get("iterations") or 0,
                "executedToolCalls": partial.get("executedToolCalls") or 0,
                "usage": partial.get("usage") or {},
                "citations": citations, "runtimeContextLayers": runtime_layers,
                "catalog": result.get("catalog") or {},
                "contextRequirementId": runtime.get("contextRequirementId") or None,
                "mcpBlocked": result.get("mcpBlocked") or []
            }
        return result

    def agent_resume_context(self, params: dict) -> dict:
        """Continue a persisted paused turn from the exact tool-call boundary.

        The caller supplies the persisted paused state plus all resolved sandbox
        results. No new user message is appended; tool results attach to the
        original assistant tool_calls and the provider loop resumes.
        """
        resume = params.get("resume") or {}
        saved = resume.get("state") or params.get("pausedState") or {}
        resolved = resume.get("resolvedResults") or params.get("resolvedResults") or []
        if not saved:
            raise ValueError("缺少暂停状态，无法继续")
        run_params = dict(params)
        run_params["resume"] = {"state": saved, "resolvedResults": resolved}
        run_params.setdefault("sessionId", params.get("sessionId") or "")
        run_params.setdefault("turnId", saved.get("turnId") or params.get("turnId"))
        run_params.setdefault("config", params.get("config") or {})
        run_params.setdefault("state", params.get("state") or {})
        runtime = dict(params.get("runtime") or {})
        runtime["contextRequirementId"] = saved.get("contextRequirementId")
        runtime["runtimeContextLayers"] = saved.get("runtimeContextLayers") or []
        run_params["runtime"] = runtime
        messages = []
        result = self._agent_run_messages(run_params, messages)
        if result.get("result", {}).get("stoppedReason") == "paused":
            partial = result["result"].get("paused") or {}
            result["pendingActions"] = partial.get("pendingActions") or []
            runtime_state = (params.get("runtime") or {})
            citations = saved.get("citations") or [
                hit.get("documentTitle", "") for hit in (runtime_state.get("knowledge") or [])
            ]
            result["pausedState"] = {
                "runtime": "python",
                "turnId": saved.get("turnId") or params.get("turnId") or "",
                "mode": saved.get("mode") or run_params.get("state", {}).get("mode", ""),
                "projectId": saved.get("projectId") or run_params.get("state", {}).get("projectId") or params.get("projectId") or "",
                "messages": result["result"].get("messages") or [],
                "toolOrder": partial.get("toolOrder") or [],
                "completedResults": partial.get("completedResults") or [],
                "iterations": partial.get("iterations") or 0,
                "executedToolCalls": partial.get("executedToolCalls") or 0,
                "usage": partial.get("usage") or {},
                "citations": citations, "runtimeContextLayers": saved.get("runtimeContextLayers") or [],
                "catalog": result.get("catalog") or saved.get("catalog") or {},
                "contextRequirementId": saved.get("contextRequirementId") or None,
                "mcpBlocked": result.get("mcpBlocked") or saved.get("mcpBlocked") or []
            }
        else:
            result["citations"] = saved.get("citations") or []
        return result

    def _ensure_schema(self) -> None:
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS py_retrieval_vectors (
              entry_id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL,
              kind TEXT NOT NULL,
              source_id TEXT NOT NULL,
              title TEXT NOT NULL DEFAULT '',
              content TEXT NOT NULL,
              vector BLOB NOT NULL,
              dim INTEGER NOT NULL,
              content_hash TEXT NOT NULL,
              metadata_json TEXT NOT NULL DEFAULT '{}',
              updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_py_retrieval_vectors_scope
              ON py_retrieval_vectors(project_id, kind);
            CREATE VIRTUAL TABLE IF NOT EXISTS py_retrieval_fts USING fts5(
              entry_id UNINDEXED,
              tokenized
            );
            CREATE TABLE IF NOT EXISTS py_retrieval_meta (key TEXT PRIMARY KEY, value TEXT);
        """)
        self.db.execute("INSERT OR REPLACE INTO py_retrieval_meta(key, value) VALUES ('embedding', ?)",
                        ("fnv1a-384-v1",))
        self.db.commit()

    @staticmethod
    def _hash(title: str, content: str) -> str:
        return hashlib.sha256(f"{title}\n{content}".encode("utf-8")).hexdigest()

    def _delete_entry(self, entry_id: str) -> None:
        self.db.execute("DELETE FROM py_retrieval_vectors WHERE entry_id = ?", (entry_id,))
        try:
            self.db.execute("DELETE FROM py_retrieval_fts WHERE entry_id = ?", (entry_id,))
        except sqlite3.OperationalError:
            pass

    def _upsert_entry(self, entry: dict) -> None:
        existing = self.db.execute(
            "SELECT content_hash, title FROM py_retrieval_vectors WHERE entry_id = ?", (entry["entry_id"],)
        ).fetchone()
        if existing and existing["content_hash"] == entry["content_hash"] and existing["title"] == entry["title"]:
            return
        vector = entry.get("vector")
        if vector is None:
            vector = embed(f"{entry['title']}\n\n{entry['content']}")
        now = entry.get("updated_at") or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.db.execute("""
            INSERT OR REPLACE INTO py_retrieval_vectors
              (entry_id, project_id, kind, source_id, title, content, vector, dim, content_hash, metadata_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            entry["entry_id"], entry["project_id"], entry["kind"], entry["source_id"],
            entry["title"], entry["content"], pack_vector(vector), DIM,
            entry["content_hash"], json.dumps(entry.get("metadata") or {}, ensure_ascii=False), now
        ))
        self.db.execute("DELETE FROM py_retrieval_fts WHERE entry_id = ?", (entry["entry_id"],))
        self.db.execute(
            "INSERT INTO py_retrieval_fts(entry_id, tokenized) VALUES (?, ?)",
            (entry["entry_id"], " ".join(tokens(f"{entry['title']} {entry['content']}")))
        )

    def _sync_scope(self, project_id: str, kind: str, entries: list[dict]) -> None:
        keep = set()
        try:
            for entry in entries:
                entry["content_hash"] = self._hash(entry["title"], entry["content"])
                row = self.db.execute("SELECT content_hash, title FROM py_retrieval_vectors WHERE entry_id = ?",
                                      (entry["entry_id"],)).fetchone()
                if row and row["content_hash"] == entry["content_hash"] and row["title"] == entry["title"]:
                    keep.add(entry["entry_id"])
                    continue
                self._upsert_entry(entry)
                keep.add(entry["entry_id"])
            existing = [r[0] for r in self.db.execute(
                "SELECT entry_id FROM py_retrieval_vectors WHERE project_id = ? AND kind = ?", (project_id, kind)
            ).fetchall()]
            for entry_id in existing:
                if entry_id not in keep:
                    self._delete_entry(entry_id)
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise

    def sync_knowledge(self, project_id: str) -> None:
        rows = self.db.execute(
            """SELECT k.id, k.document_id, k.chunk_index, k.content, k.embedding_json, d.title
               FROM knowledge_chunks k LEFT JOIN documents d ON d.id = k.document_id
               WHERE k.project_id = ? ORDER BY k.rowid ASC""", (project_id,)
        ).fetchall()
        entries = []
        for row in rows:
            try:
                vector = json.loads(row["embedding_json"])
            except Exception:
                vector = embed(row["content"] or "")
            entries.append({
                "entry_id": f"k:{row['id']}", "project_id": project_id, "kind": "knowledge",
                "source_id": row["document_id"], "title": row["title"] or "未知文档",
                "content": row["content"] or "", "vector": vector,
                "metadata": {"documentId": row["document_id"], "chunkIndex": row["chunk_index"]}
            })
        self._sync_scope(project_id, "knowledge", entries)

    def get_memory_settings(self) -> dict:
        fallback = {
            "persona": "你是 AI 工作台的资深产品与项目分析助手，回答直接、结构化、基于证据。",
            "boundaries": "只基于项目文档、代码库、项目记忆、版本记忆与检索证据输出；不确定的内容标注“待确认”；不编造不存在的事实，不自行修改已确认基线。",
            "rules": "优先使用项目记忆与版本记忆；需求、设计、BRP、PRD、原型等产出由人工确认后作为基线；设计新版本时主动检查未上线版本的冲突风险。"
        }
        row = self.db.execute("SELECT value FROM settings WHERE key = 'ai_memory_settings'").fetchone()
        if not row or not row["value"]:
            return fallback
        try:
            parsed = json.loads(row["value"])
            if not isinstance(parsed, dict):
                return fallback
            return {key: parsed[key] if isinstance(parsed.get(key), str) else fallback[key] for key in fallback}
        except Exception:
            return fallback

    def list_memory_items(self, project_id: str, layer=None, version_id=None) -> list[dict]:
        sql = "SELECT * FROM memory_items WHERE project_id = ?"
        params = [project_id]
        if layer:
            sql += " AND layer = ?"
            params.append(layer)
        if version_id:
            sql += " AND version_id = ?"
            params.append(version_id)
        sql += " ORDER BY layer ASC, rowid ASC"
        rows = self.db.execute(sql, params).fetchall()
        weights = {"project_overview": 0, "project_existing_logic": 1, "project_learnings": 2,
                   "project_flows": 3, "project_architecture": 4, "project_core_links": 5,
                   "project_data_links": 6, "version_summary": 7, "requirement": 8,
                   "session_context": 9}
        rows = sorted(rows, key=lambda row: (row["layer"], weights.get(row["kind"], 10)))
        return [{
            "id": row["id"], "projectId": row["project_id"],
            "layer": row["layer"] if row["layer"] in ("version", "session") else "project",
            "kind": row["kind"], "title": row["title"], "content": row["content"],
            "businessUnitId": row["business_unit_id"] or None, "versionId": row["version_id"] or None,
            "sourceKind": row["source_kind"] or None, "sourceId": row["source_id"] or None,
            "confidence": row["confidence"], "status": row["status"],
            "createdAt": row["created_at"], "updatedAt": row["updated_at"]
        } for row in rows]

    def sync_memory(self, project_id: str) -> None:
        rows = self.db.execute(
            "SELECT * FROM memory_items WHERE project_id = ? AND status = 'active' ORDER BY rowid ASC", (project_id,)
        ).fetchall()
        entries = []
        for row in rows:
            entries.append({
                "entry_id": f"m:{row['id']}", "project_id": project_id, "kind": "memory",
                "source_id": row["id"], "title": row["title"] or "", "content": row["content"] or "",
                "metadata": {
                    "layer": row["layer"], "kind": row["kind"], "versionId": row["version_id"],
                    "sessionSourceId": row["source_id"], "confidence": row["confidence"],
                    "updatedAt": row["updated_at"] or ""
                }
            })
        self._sync_scope(project_id, "memory", entries)

    def _fts_scores(self, query: str, limit: int = 40) -> dict[str, float]:
        query_tokens = list(set(tokens(query)))[:64]
        if not query_tokens:
            return {}
        match = " OR ".join('"' + token.replace('"', '""') + '"' for token in query_tokens)
        try:
            rows = self.db.execute(
                "SELECT entry_id, bm25(py_retrieval_fts) AS score FROM py_retrieval_fts WHERE py_retrieval_fts MATCH ? ORDER BY score LIMIT ?",
                (match, limit)
            ).fetchall()
        except sqlite3.OperationalError:
            return {}
        # bm25() returns a negative value: more negative = better.
        return {row["entry_id"]: float(row["score"]) for row in rows}

    def _rank(self, project_id: str, kind: str, query: str, where_meta=None, limit: int = 8) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM py_retrieval_vectors WHERE project_id = ? AND kind = ?", (project_id, kind)
        ).fetchall()
        fts = self._fts_scores(query)
        q_vec = embed(query)
        q_tokens = set(tokens(query))
        scored = []
        for row in rows:
            meta = json.loads(row["metadata_json"] or "{}")
            if where_meta and not where_meta(meta):
                continue
            cos = cosine(q_vec, unpack_vector(row["vector"]))
            kw = keyword_score(list(q_tokens), f"{row['title']} {row['content']}")
            score = 0.65 * cos + 0.35 * kw
            if row["entry_id"] in fts:
                score += 0.15
            scored.append((score, row, meta))
        scored.sort(key=lambda item: item[0], reverse=True)
        return [
            {"entry_id": row["entry_id"], "title": row["title"], "content": row["content"],
             "source_id": row["source_id"], "metadata": meta, "score": score}
            for score, row, meta in scored[:limit]
        ]

    # ---------- optional semantic backend: FastEmbed + Chroma (when installed) ----------
    @staticmethod
    def _model_cache_dir():
        if not getattr(sys, "frozen", False):
            return pathlib.Path(__file__).parent / "models"
        bundled = pathlib.Path(getattr(sys, "_MEIPASS", pathlib.Path(__file__).parent)) / "models"
        override = os.environ.get("WORKBENCH_MODEL_DIR", "").strip()
        local_app_data = os.environ.get("LOCALAPPDATA")
        if override:
            user_cache = pathlib.Path(override)
        elif local_app_data:
            user_cache = pathlib.Path(local_app_data) / "AI-Workbench" / "models"
        else:
            user_cache = pathlib.Path.home() / ".ai-workbench" / "models"
        marker = user_cache / ".model-cache-ready"
        if marker.exists():
            return user_cache
        if not bundled.is_dir():
            return bundled
        # Installed resources may be read-only. FastEmbed needs writable lock/cache
        # files, so seed a per-user cache once from the bundled offline model.
        user_cache.mkdir(parents=True, exist_ok=True)
        shutil.copytree(bundled, user_cache, dirs_exist_ok=True)
        marker.write_text("AI Workbench bundled embedding cache v1\n", encoding="utf-8")
        return user_cache

    def _semantic(self):
        if self._semantic_checked:
            return self._semantic_bundle
        self._semantic_checked = True
        if not self.db_path or self.db_path == ":memory:":
            return None
        try:
            os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
            config = self._memory_backend_runtime_config()
            backend = memory_backend.MemoryBackend(config, self.db, self.db_path, self._model_cache_dir())
            backend.initialize()
            self._semantic_backend = backend
            self._semantic_bundle = (backend, backend.knowledge_collection, backend.memory_collection)
            self._semantic_error = ""
        except Exception as exc:  # noqa: BLE001 - fallback is configurable and must stay observable
            self._semantic_error = str(exc)
            sys.stderr.write(f"Semantic retrieval unavailable: {exc}\n")
            self._semantic_bundle = None
        return self._semantic_bundle

    def _memory_backend_runtime_config(self) -> dict:
        config = memory_backend.get_persisted_config(self.db)
        secrets_row = self.db.execute(
            "SELECT value FROM settings WHERE key = ?", ("ai_memory_backend_secrets",)
        ).fetchone()
        secrets = json.loads(secrets_row[0]) if secrets_row and secrets_row[0] else {}
        for section in ("embedding", "vectorStore"):
            encrypted = secrets.get(section)
            if encrypted:
                try:
                    config[section]["apiKey"] = self._vault_host_decrypt(str(encrypted))
                except Exception as exc:  # noqa: BLE001
                    raise memory_backend.MemoryBackendError(f"{section} API key decryption failed: {exc}") from exc
        return memory_backend.normalize_config(config)

    def _reset_semantic_backend(self) -> None:
        old = self._semantic_backend
        self._semantic_backend = None
        self._semantic_bundle = None
        self._semantic_checked = False
        self._semantic_error = ""
        if old is not None:
            try:
                old.close()
            except Exception:  # noqa: BLE001
                pass

    def _disable_semantic_backend(self, error: Exception | str) -> None:
        old = self._semantic_backend
        self._semantic_backend = None
        self._semantic_bundle = None
        self._semantic_checked = True
        self._semantic_error = str(error)
        if old is not None:
            try:
                old.close()
            except Exception:  # noqa: BLE001
                pass

    def _semantic_required(self) -> bool:
        try:
            fallback = memory_backend.get_persisted_config(self.db).get("fallback") or {}
            return bool(fallback.get("strict")) or fallback.get("policy") == "off"
        except Exception:
            return False

    def _semantic_failure(self):
        if self._semantic_required():
            raise memory_backend.MemoryBackendError(self._semantic_error or "Semantic retrieval is unavailable")
        return None

    def memory_backend_get(self) -> dict:
        return memory_backend.redact_config(memory_backend.get_persisted_config(self.db))

    def memory_backend_save(self, config: dict | None, secrets: dict | None = None) -> dict:
        saved = memory_backend.save_persisted_config(self.db, config or {})
        if secrets is not None:
            normalized = {}
            for section in ("embedding", "vectorStore"):
                value = secrets.get(section) if isinstance(secrets, dict) else None
                if isinstance(value, str) and value.strip():
                    normalized[section] = value.strip()
            current = self.db.execute(
                "SELECT value FROM settings WHERE key = ?", ("ai_memory_backend_secrets",)
            ).fetchone()
            merged = json.loads(current[0]) if current and current[0] else {}
            for section in ("embedding", "vectorStore"):
                if isinstance(secrets, dict) and section in secrets:
                    if normalized.get(section):
                        merged[section] = normalized[section]
                    else:
                        merged.pop(section, None)
            with self.db:
                self.db.execute(
                    "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    ("ai_memory_backend_secrets", json.dumps(merged, ensure_ascii=False))
                )
        self._reset_semantic_backend()
        return self.memory_backend_get()

    @staticmethod
    def _embed_many(embedder, texts: list[str]) -> list[list[float]]:
        return [[float(x) for x in vec] for vec in embedder.embed(texts)]

    def _sync_chroma(self, project_id: str) -> None:
        bundle = self._semantic()
        if not bundle:
            return
        embedder, knowledge, memory = bundle
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

        # knowledge chunks -> Chroma collection
        existing = knowledge.get(where={"projectId": project_id}, include=["metadatas"])
        old_hashes = {id_: (meta or {}).get("contentHash") for id_, meta in zip(existing["ids"], existing["metadatas"])}
        rows = self.db.execute(
            """SELECT k.id, k.document_id, k.chunk_index, k.content, d.title
               FROM knowledge_chunks k LEFT JOIN documents d ON d.id = k.document_id
               WHERE k.project_id = ? ORDER BY k.rowid ASC""", (project_id,)
        ).fetchall()
        pending_ids, pending_texts, pending_meta = [], [], []
        keep = set()
        for row in rows:
            entry_id = f"k:{row['id']}"
            keep.add(entry_id)
            title = row["title"] or "未知文档"
            # knowledge_chunks.content already includes the document title (TS/Python chunking).
            text = row["content"] or ""
            digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
            if old_hashes.get(entry_id) == digest:
                continue
            pending_ids.append(entry_id)
            pending_texts.append(text)
            pending_meta.append({
                "projectId": project_id, "documentId": row["document_id"] or "",
                "chunkIndex": int(row["chunk_index"] or 0), "title": title,
                "contentHash": digest, "source": "knowledge_chunks"
            })
        if pending_ids:
            vectors = self._embed_many(embedder, pending_texts)
            knowledge.upsert(ids=pending_ids, embeddings=vectors, documents=pending_texts, metadatas=pending_meta)
        stale = [id_ for id_ in old_hashes if id_ not in keep]
        if stale:
            knowledge.delete(ids=stale)

        # memory items -> Chroma collection
        existing = memory.get(where={"projectId": project_id}, include=["metadatas"])
        old_hashes = {id_: (meta or {}).get("contentHash") for id_, meta in zip(existing["ids"], existing["metadatas"])}
        rows = self.db.execute(
            "SELECT * FROM memory_items WHERE project_id = ? AND status = 'active' ORDER BY rowid ASC", (project_id,)
        ).fetchall()
        pending_ids, pending_texts, pending_meta = [], [], []
        keep = set()
        for row in rows:
            entry_id = f"m:{row['id']}"
            keep.add(entry_id)
            title = row["title"] or ""
            text = f"{title}\n\n{row['content'] or ''}"
            digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
            if old_hashes.get(entry_id) == digest:
                continue
            pending_ids.append(entry_id)
            pending_texts.append(text)
            meta = {
                "projectId": project_id, "layer": row["layer"] or "", "kind": row["kind"] or "",
                "title": title, "confidence": float(row["confidence"] or 1.0),
                "updatedAt": row["updated_at"] or "", "contentHash": digest,
                "sessionSourceId": row["source_id"] or "", "versionId": row["version_id"] or ""
            }
            pending_meta.append(meta)
        if pending_ids:
            vectors = self._embed_many(embedder, pending_texts)
            memory.upsert(ids=pending_ids, embeddings=vectors, documents=pending_texts, metadatas=pending_meta)
        stale = [id_ for id_ in old_hashes if id_ not in keep]
        if stale:
            memory.delete(ids=stale)

    @staticmethod
    def _distance_to_score(distance, metric: str = "cosine") -> float:
        try:
            value = float(distance)
            if metric == "l2":
                return 1.0 / (1.0 + max(0.0, value))
            return 1.0 - value
        except Exception:
            return 0.0

    def _semantic_search_knowledge(self, project_id: str, query: str, limit: int):
        bundle = self._semantic()
        if not bundle:
            return self._semantic_failure()
        try:
            embedder, knowledge, _memory = bundle
            config = embedder.config
            retrieval = config["retrieval"]["knowledge"]
            metric = config["index"]["metric"]
            self._sync_chroma(project_id)
            qvec = self._embed_many(embedder, [query])[0]
            candidate = max(int(limit or 4), int(retrieval.get("candidateK") or 20))
            res = knowledge.query(query_embeddings=[qvec], n_results=max(1, min(candidate, 200)),
                                  where={"projectId": project_id}, include=["documents", "metadatas", "distances"])
            hits = []
            for i, entry_id in enumerate(res.get("ids", [[]])[0]):
                meta = (res.get("metadatas") or [[]])[0][i] or {}
                score = self._distance_to_score((res.get("distances") or [[]])[0][i], metric)
                if score < float(retrieval.get("minScore") or 0.0):
                    continue
                hits.append({
                    "documentId": meta.get("documentId", ""), "documentTitle": meta.get("title", "未知文档"),
                    "chunkIndex": int(meta.get("chunkIndex", 0)),
                    "content": (res.get("documents") or [[]])[0][i] or "",
                    "score": score
                })
            return hits[:max(1, int(limit or 4))]
        except Exception as exc:  # noqa: BLE001
            self._disable_semantic_backend(exc)
            sys.stderr.write(f"Chroma knowledge query failed: {exc}\n")
            if self._semantic_required():
                raise memory_backend.MemoryBackendError(str(exc)) from exc
            return None

    def _semantic_memory(self, project_id: str, session_id: str, version_id, query: str):
        bundle = self._semantic()
        if not bundle:
            return self._semantic_failure()
        try:
            embedder, _knowledge, memory = bundle
            config = embedder.config
            metric = config["index"]["metric"]
            self._sync_chroma(project_id)
            qvec = self._embed_many(embedder, [query])[0]
            filters = {
                "project": {"$and": [{"projectId": project_id}, {"layer": "project"}]},
                "version": {"$and": [{"projectId": project_id}, {"layer": "version"}, {"versionId": version_id or ""}]} if version_id else None,
                "session": {"$and": [{"projectId": project_id}, {"layer": "session"}, {"sessionSourceId": session_id or ""}]}
            }
            caps = {layer: memory_backend.resolve_top_k(config, "memory", layer) for layer in ("project", "version", "session")}
            layers = {}
            for layer, where in filters.items():
                items = []
                if where is not None:
                    res = memory.query(query_embeddings=[qvec], n_results=caps[layer], where=where,
                                       include=["documents", "metadatas", "distances"])
                    for i, entry_id in enumerate((res.get("ids") or [[]])[0]):
                        meta = (res.get("metadatas") or [[]])[0][i] or {}
                        content = (res.get("documents") or [[]])[0][i] or ""
                        # Chroma stored "title\n\ncontent"; strip the title prefix for the TS layer formatter.
                        prefix = f"{meta.get('title', '')}\n\n"
                        items.append({
                            "id": entry_id[2:] if entry_id.startswith("m:") else entry_id,
                            "title": meta.get("title", ""), "content": content[len(prefix):] if content.startswith(prefix) else content,
                            "kind": meta.get("kind", ""), "confidence": meta.get("confidence", 1.0),
                            "updatedAt": meta.get("updatedAt", ""),
                            "score": self._distance_to_score((res.get("distances") or [[]])[0][i], metric)
                        })
                layers[layer] = items
            return {"layers": layers}
        except Exception as exc:  # noqa: BLE001
            self._disable_semantic_backend(exc)
            sys.stderr.write(f"Chroma memory query failed: {exc}\n")
            if self._semantic_required():
                raise memory_backend.MemoryBackendError(str(exc)) from exc
            return None

    def health(self) -> dict:
        return {"ok": True, "version": "0.2.0", "mode": "sqlite-fts5-hashvector-fallback", "dimension": DIM}

    def memory_backend_status(self) -> dict:
        bundle = self._semantic()
        if not bundle:
            return {
                "mode": "sqlite-fts5-hashvector-fallback", "provider": "hash-fts5",
                "dimension": DIM, "fallback": True, "index": "sqlite-bruteforce",
                "error": self._semantic_error or "",
            }
        backend = bundle[0]
        try:
            status = backend.status()
            if backend.config["embedding"]["provider"] == "fastembed":
                status["modelCacheDir"] = str(self._model_cache_dir())
            return status
        except Exception as exc:
            return {"mode": "semantic-unavailable", "fallback": True, "error": str(exc)}

    def projects_list(self) -> list[dict]:
        """Read-only domain API mirroring WorkspaceDatabase.listProjects()."""
        rows = self.db.execute("SELECT * FROM projects ORDER BY created_at ASC, rowid ASC").fetchall()
        return [{
            "id": row["id"], "name": row["name"], "short": row["short_name"],
            "summary": row["summary"], "stage": row["stage"], "progress": row["progress"],
            "color": row["color"], "currentVersionId": row["current_version_id"] or None
        } for row in rows]

    @staticmethod
    def _project_summary(row) -> dict:
        return {
            "id": row["id"], "name": row["name"], "short": row["short_name"],
            "summary": row["summary"], "stage": row["stage"], "progress": row["progress"],
            "color": row["color"], "currentVersionId": row["current_version_id"] or None
        }

    def update_project(self, project_id: str, input: dict) -> dict:
        columns = {"name": "name", "shortName": "short_name", "summary": "summary",
                   "stage": "stage", "progress": "progress", "color": "color"}
        sets, values = [], []
        for key, column in columns.items():
            if key in input and input[key] is not None:
                sets.append(f"{column} = ?")
                values.append(input[key])
        if sets:
            sets.append("updated_at = ?")
            values.append(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
            values.append(project_id)
            cur = self.db.execute(f"UPDATE projects SET {', '.join(sets)} WHERE id = ?", values)
            self.db.commit()
            if cur.rowcount == 0:
                raise ValueError("project not found")
        row = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not row:
            raise ValueError("project not found")
        return self._project_summary(row)

    def set_current_project(self, project_id: str) -> dict:
        row = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not row:
            raise ValueError("project not found")
        self.db.execute(
            "INSERT INTO settings(key, value) VALUES ('current_project_id', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (project_id,)
        )
        self.db.commit()
        return self._project_summary(row)

    def versions_list(self, project_id: str) -> list[dict]:
        project = self.db.execute("SELECT current_version_id FROM projects WHERE id = ?", (project_id,)).fetchone()
        current_id = project["current_version_id"] if project else None
        rows = self.db.execute("SELECT * FROM versions WHERE project_id = ?", (project_id,)).fetchall()
        def sort_key(row):
            return (0 if row["id"] == current_id else 1, -len(row["label"] or ""), row["label"] or "")
        result = []
        for row in sorted(rows, key=sort_key):
            status = row["status"] or "未上线"
            release = row["release_status"] if "release_status" in row.keys() else ""
            result.append({
                "id": row["id"], "projectId": row["project_id"], "businessUnitId": row["business_unit_id"],
                "label": row["label"], "date": row["date"], "summary": row["summary"], "status": status,
                "releaseStatus": release or status, "isCurrent": row["id"] == current_id
            })
        return result

    def _version_summary(self, row, current_id) -> dict:
        status = row["status"] or "未上线"
        release = row["release_status"] if "release_status" in row.keys() and row["release_status"] else status
        return {
            "id": row["id"], "projectId": row["project_id"], "businessUnitId": row["business_unit_id"],
            "label": row["label"], "date": row["date"], "summary": row["summary"], "status": status,
            "releaseStatus": release, "isCurrent": row["id"] == current_id
        }

    def create_version(self, project_id: str, input: dict) -> dict:
        label = (input.get("label") or "").strip()
        if not label:
            raise ValueError("version label required")
        if self.db.execute("SELECT id FROM versions WHERE project_id = ? AND label = ?", (project_id, label)).fetchone():
            raise ValueError("version label already exists")
        release = (input.get("releaseStatus") or "未上线").strip() or "未上线"
        version_id = f"version_{uuid.uuid4().hex[:16]}"
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        summary = (input.get("summary") or "").strip() or "由工作台创建的版本"
        self.db.execute(
            """INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, status, release_status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (version_id, project_id, input.get("businessUnitId", ""), label, "今天", summary, release, release, now, now)
        )
        self.db.commit()
        row = self.db.execute("SELECT * FROM versions WHERE id = ?", (version_id,)).fetchone()
        current = self.db.execute("SELECT current_version_id FROM projects WHERE id = ?", (project_id,)).fetchone()
        return self._version_summary(row, current["current_version_id"] if current else None)

    def update_version(self, version_id: str, input: dict) -> dict:
        row = self.db.execute("SELECT * FROM versions WHERE id = ?", (version_id,)).fetchone()
        if not row:
            raise ValueError("version not found")
        label = (input.get("label") if input.get("label") is not None else row["label"]).strip()
        if not label:
            raise ValueError("version label required")
        if self.db.execute("SELECT id FROM versions WHERE project_id = ? AND label = ? AND id <> ?",
                           (row["project_id"], label, version_id)).fetchone():
            raise ValueError("version label already exists")
        unit_id = input.get("businessUnitId") or row["business_unit_id"]
        if not self.db.execute("SELECT id FROM business_units WHERE id = ? AND project_id = ?",
                               (unit_id, row["project_id"])).fetchone():
            raise ValueError("invalid business unit")
        release = (input.get("releaseStatus") or "").strip()
        legacy = (input.get("status") or "").strip()
        if not release and legacy in ("未上线", "开发中", "已上线", "已归档"):
            release = "已上线" if legacy == "已归档" else legacy
        release = release or row["release_status"] or "未上线"
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.db.execute(
            """UPDATE versions SET label = ?, summary = ?, status = ?, release_status = ?, business_unit_id = ?, updated_at = ?
               WHERE id = ?""",
            (label, input.get("summary") if input.get("summary") is not None else row["summary"],
             release, release, unit_id, now, version_id)
        )
        self.db.commit()
        row = self.db.execute("SELECT * FROM versions WHERE id = ?", (version_id,)).fetchone()
        current = self.db.execute("SELECT current_version_id FROM projects WHERE id = ?", (row["project_id"],)).fetchone()
        return self._version_summary(row, current["current_version_id"] if current else None)

    def set_current_version(self, project_id: str, version_id: str) -> list[dict]:
        if not self.db.execute("SELECT id FROM versions WHERE id = ? AND project_id = ?", (version_id, project_id)).fetchone():
            raise ValueError("version not found")
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.db.execute("UPDATE projects SET current_version_id = ?, updated_at = ? WHERE id = ?", (version_id, now, project_id))
        self.db.commit()
        return self.versions_list(project_id)

    def delete_version(self, version_id: str) -> None:
        row = self.db.execute("SELECT * FROM versions WHERE id = ?", (version_id,)).fetchone()
        if not row:
            raise ValueError("version not found")
        count = self.db.execute("SELECT COUNT(*) FROM requirements WHERE version_id = ?", (version_id,)).fetchone()[0]
        if count > 0:
            raise ValueError("version has linked requirements")
        with self.db:
            self.db.execute("DELETE FROM prd_documents WHERE version_id = ?", (version_id,))
            self.db.execute("UPDATE requirement_points SET version_id = NULL WHERE version_id = ?", (version_id,))
            self.db.execute("DELETE FROM versions WHERE id = ?", (version_id,))
            current = self.db.execute("SELECT current_version_id FROM projects WHERE id = ?", (row["project_id"],)).fetchone()
            if current and current["current_version_id"] == version_id:
                nxt = self.db.execute(
                    "SELECT id FROM versions WHERE project_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1", (row["project_id"],)
                ).fetchone()
                now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                self.db.execute("UPDATE projects SET current_version_id = ?, updated_at = ? WHERE id = ?",
                                (nxt["id"] if nxt else None, now, row["project_id"]))

    def requirements_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute("SELECT * FROM requirements WHERE project_id = ? ORDER BY created_at ASC", (project_id,)).fetchall()
        points = self.db.execute(
            """SELECT rp.requirement_id, rp.version_id FROM requirement_points rp
               JOIN requirements r ON r.id = rp.requirement_id WHERE r.project_id = ?""", (project_id,)
        ).fetchall()
        counts: dict[str, int] = {}
        versions: dict[str, set] = {}
        for point in points:
            rid = point["requirement_id"]
            counts[rid] = counts.get(rid, 0) + 1
            if point["version_id"]:
                versions.setdefault(rid, set()).add(point["version_id"])
        return [{
            "id": row["id"], **({"requirementNo": row["requirement_no"]} if row["requirement_no"] else {}),
            "projectId": row["project_id"], "title": row["title"], "summary": row["summary"],
            **({"versionId": row["version_id"]} if row["version_id"] else {}), "versionLabel": row["version_label"],
            "priority": row["priority"], "refineStatus": row["refine_status"],
            "deliveryStatus": row["delivery_status"], "designStatus": row["design_status"] or "待确认",
            "pointVersionIds": sorted(versions.get(row["id"], set())), "pointCount": counts.get(row["id"], 0)
        } for row in rows]

    def documents_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute("SELECT * FROM documents WHERE project_id = ? ORDER BY rowid ASC", (project_id,)).fetchall()
        result = []
        for row in rows:
            item = {
                "id": row["id"], "projectId": row["project_id"], "title": row["title"], "type": row["type"],
                "status": row["status"], "updatedAt": row["updated_at"], "size": row["size"], "content": row["content"],
                "folderId": row["folder_id"], "enabled": bool(row["enabled"]),
                **({"filePath": row["file_path"]} if row["file_path"] else {}),
                **({"mimeType": row["mime_type"]} if row["mime_type"] else {}),
                "businessUnitId": row["business_unit_id"], "versionId": row["version_id"]
            }
            result.append(item)
        return result

    def get_requirement_detail(self, requirement_id: str) -> dict:
        row = self.db.execute("SELECT * FROM requirements WHERE id = ?", (requirement_id,)).fetchone()
        if not row:
            raise ValueError("requirement not found")
        points = self.db.execute(
            "SELECT * FROM requirement_points WHERE requirement_id = ? ORDER BY position ASC, rowid ASC",
            (requirement_id,)
        ).fetchall()
        document_ids = [r["document_id"] for r in self.db.execute(
            "SELECT document_id FROM requirement_documents WHERE requirement_id = ?", (requirement_id,)
        ).fetchall()]
        history = self.db.execute(
            "SELECT * FROM requirement_history WHERE requirement_id = ? ORDER BY created_at DESC, rowid DESC",
            (requirement_id,)
        ).fetchall()
        versions = self.versions_list(row["project_id"])
        version_prototype = None
        if row["version_id"]:
            version_prototype = self.db.execute(
                "SELECT prototype_html, prototype_generated_at, prototype_meta_json FROM versions WHERE id = ?",
                (row["version_id"],)
            ).fetchone()

        def parse(value, fallback):
            try:
                parsed = json.loads(value or "")
                return parsed if isinstance(parsed, type(fallback)) else fallback
            except Exception:
                return fallback

        prototype_design = None
        if version_prototype:
            meta = parse(version_prototype["prototype_meta_json"], {})
            if isinstance(meta, dict):
                prototype_design = meta.get("design")
        labels = {item["id"]: item.get("label", "") for item in versions}
        point_items = []
        for point in points:
            raw_history = parse(point["version_history_json"], [])
            point_history = []
            for entry in raw_history:
                if not isinstance(entry, dict):
                    continue
                point_history.append({
                    "at": entry.get("at") or "", "fromVersionId": entry.get("fromVersionId") or "",
                    "fromLabel": entry.get("fromLabel") or "", "toVersionId": entry.get("toVersionId") or "",
                    "toLabel": entry.get("toLabel") or ""
                })
            if point["version_id"] == "unscheduled":
                version_label = "未排期"
            elif point["version_id"]:
                version_label = labels.get(point["version_id"]) or "未知版本"
            else:
                version_label = row["version_label"]
            point_items.append({
                "id": point["id"], "requirementId": point["requirement_id"], "title": point["title"],
                "detail": point["detail"], "status": point["status"], "position": point["position"],
                "versionId": point["version_id"] or None, "versionLabel": version_label,
                "history": point_history
            })
        impacts = []
        for item in parse(row["design_impacts_json"], []):
            if isinstance(item, dict):
                impacts.append({
                    "dimension": item.get("dimension") or "", "detail": item.get("detail") or "",
                    "status": item.get("status") or "待确认"
                })
        pages = []
        for index, page in enumerate(parse(row["prototype_pages_json"], [])):
            if not isinstance(page, dict):
                page = {}
            pages.append({
                "id": page.get("id") or f"page-{index + 1}", "title": page.get("title") or f"页面 {index + 1}",
                "description": page.get("description") or ""
            })
        result = {
            "id": row["id"], "projectId": row["project_id"], "title": row["title"], "summary": row["summary"],
            "requirementNo": row["requirement_no"] or None, "versionId": row["version_id"] or None,
            "versionLabel": row["version_label"], "priority": row["priority"],
            "refineStatus": row["refine_status"], "deliveryStatus": row["delivery_status"],
            "businessUnitId": row["business_unit_id"] or "", "designStatus": row["design_status"] or "待确认",
            "points": point_items, "documentIds": document_ids,
            "designFlow": row["design_flow"] or "", "designNote": row["design_note"] or "",
            "designLogic": row["design_logic"] or "", "designImpacts": impacts,
            "designFlows": parse(row["design_flows_json"], []), "prototypeDraft": row["prototype_draft"] or "",
            "prototypePages": pages,
            "prototypeHtml": (version_prototype["prototype_html"] if version_prototype else None) or row["prototype_html"] or "",
            "prototypeGeneratedAt": (version_prototype["prototype_generated_at"] if version_prototype else None) or row["prototype_generated_at"] or "",
            "prototypeVersionLevel": bool(version_prototype["prototype_html"]) if version_prototype else False,
            "prototypeDesign": prototype_design, "effortHours": row["effort_hours"] or 0,
            "actualHours": row["actual_hours"] or 0, "dueDate": row["due_date"] or "",
            "deliveryNote": row["delivery_note"] or "",
            "history": [{"id": item["id"], "kind": item["kind"], "content": item["content"], "createdAt": item["created_at"]} for item in history]
        }
        if not result["requirementNo"]:
            result.pop("requirementNo")
        if not result["versionId"]:
            result.pop("versionId")
        if prototype_design is None:
            result.pop("prototypeDesign")
        return result

    def get_prd(self, project_id: str, version_id: str):
        row = self.db.execute(
            "SELECT * FROM prd_documents WHERE project_id = ? AND version_id = ?", (project_id, version_id)
        ).fetchone()
        if not row:
            return None
        try:
            raw_sections = json.loads(row["sections_json"] or "[]")
            if not isinstance(raw_sections, list):
                raw_sections = []
        except Exception:
            raw_sections = []
        sections = []
        for index, item in enumerate(raw_sections):
            section = {"id": f"s-{index}", "title": f"章节 {index + 1}", "body": item} if isinstance(item, str) else (
                item if isinstance(item, dict) else {}
            )
            sections.append({
                "id": section.get("id") or f"s-{index}",
                "title": section.get("title") or f"章节 {index + 1}",
                "body": section.get("body") or ""
            })
        try:
            raw_shots = json.loads(row["screenshots_json"] or "[]")
            screenshots = [item for item in raw_shots if isinstance(item, dict)]
        except Exception:
            screenshots = []
        return {
            "id": row["id"], "projectId": row["project_id"], "versionId": row["version_id"],
            "title": row["title"], "version": row["version"], "updatedAt": row["updated_at"],
            "sections": sections, "screenshots": screenshots
        }

    def read_tool_output(self, output_id: str, start=0, max_chars=2000) -> dict:
        output_id = str(output_id or "").strip()
        if not re.fullmatch(r"[a-f0-9]{24}", output_id):
            raise ValueError("无效的工具输出 ID")
        file_path = pathlib.Path(self.db_path).parent / "cache" / "tool-outputs" / f"{output_id}.txt"
        if not file_path.is_file():
            raise ValueError("工具输出不存在或已被清理")
        content = file_path.read_text(encoding="utf-8")
        try:
            offset = max(0, math.floor(float(start))) if isinstance(start, (int, float)) else 0
        except Exception:
            offset = 0
        try:
            limit = max(1, min(2400, math.floor(float(max_chars)))) if isinstance(max_chars, (int, float)) else 2000
        except Exception:
            limit = 2000
        actual_start = min(offset, len(content))
        end = min(len(content), actual_start + limit)
        return {
            "outputId": output_id, "totalChars": len(content), "start": actual_start, "end": end,
            "nextStart": end if end < len(content) else None, "content": content[actual_start:end]
        }

    def business_units_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute("SELECT * FROM business_units WHERE project_id = ?", (project_id,)).fetchall()
        counts = dict(self.db.execute(
            "SELECT business_unit_id, COUNT(*) FROM versions WHERE project_id = ? GROUP BY business_unit_id", (project_id,)
        ).fetchall())
        return [{
            "id": row["id"], "projectId": row["project_id"], "name": row["name"],
            "description": row["description"], "owner": row["owner"], "status": row["status"],
            "versionCount": int(counts.get(row["id"], 0))
        } for row in rows]

    def document_folders_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM document_folders WHERE project_id = ? ORDER BY position ASC, rowid ASC", (project_id,)
        ).fetchall()
        return [{
            "id": row["id"], "projectId": row["project_id"], "parentId": row["parent_id"], "name": row["name"]
        } for row in rows]

    def add_requirement_point(self, requirement_id: str, title: str, detail: str) -> dict:
        clean = (title or "").strip()
        if not clean:
            raise ValueError("requirement point title required")
        if not self.db.execute("SELECT id FROM requirements WHERE id = ?", (requirement_id,)).fetchone():
            raise ValueError("requirement not found")
        max_pos = self.db.execute(
            "SELECT COALESCE(MAX(position), -1) FROM requirement_points WHERE requirement_id = ?", (requirement_id,)
        ).fetchone()[0]
        point_id = f"rp_{uuid.uuid4().hex[:16]}"
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "INSERT INTO requirement_points (id, requirement_id, title, detail, status, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (point_id, requirement_id, clean, (detail or "").strip(), "待确认", int(max_pos) + 1, now)
        )
        self.db.execute("UPDATE requirements SET updated_at = ? WHERE id = ?", (now, requirement_id))
        self.db.commit()
        return {"pointId": point_id}

    def update_requirement_point(self, point_id: str, input: dict) -> dict:
        row = self.db.execute("SELECT * FROM requirement_points WHERE id = ?", (point_id,)).fetchone()
        if not row:
            raise ValueError("requirement point not found")
        title = (input.get("title") if input.get("title") is not None else row["title"]).strip()
        if not title:
            raise ValueError("requirement point title required")
        self.db.execute(
            "UPDATE requirement_points SET title = ?, detail = ?, status = ? WHERE id = ?",
            (title, input["detail"] if input.get("detail") is not None else row["detail"],
             input["status"] if input.get("status") is not None else row["status"], point_id)
        )
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute("UPDATE requirements SET updated_at = ? WHERE id = ?", (now, row["requirement_id"]))
        self.db.commit()
        return {"requirementId": row["requirement_id"]}

    def delete_requirement_point(self, point_id: str) -> dict:
        row = self.db.execute("SELECT requirement_id FROM requirement_points WHERE id = ?", (point_id,)).fetchone()
        if not row:
            raise ValueError("requirement point not found")
        self.db.execute("DELETE FROM requirement_points WHERE id = ?", (point_id,))
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute("UPDATE requirements SET updated_at = ? WHERE id = ?", (now, row["requirement_id"]))
        self.db.commit()
        return {"requirementId": row["requirement_id"]}

    def create_document_folder(self, project_id: str, input: dict) -> dict:
        name = (input.get("name") or "").strip()
        if not name:
            raise ValueError("folder name required")
        if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise ValueError("project not found")
        parent_id = input.get("parentId") or None
        if parent_id and not self.db.execute(
            "SELECT id FROM document_folders WHERE id = ? AND project_id = ?", (parent_id, project_id)
        ).fetchone():
            raise ValueError("parent folder not found")
        max_pos = self.db.execute(
            "SELECT COALESCE(MAX(position), -1) FROM document_folders WHERE project_id = ? AND parent_id IS ?",
            (project_id, parent_id)
        ).fetchone()[0]
        folder_id = f"folder_{uuid.uuid4().hex[:16]}"
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "INSERT INTO document_folders (id, project_id, parent_id, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (folder_id, project_id, parent_id, name, int(max_pos) + 1, now, now)
        )
        self.db.commit()
        return {"id": folder_id, "projectId": project_id, "parentId": parent_id, "name": name}

    def update_document_folder(self, folder_id: str, input: dict) -> dict:
        row = self.db.execute("SELECT * FROM document_folders WHERE id = ?", (folder_id,)).fetchone()
        if not row:
            raise ValueError("folder not found")
        name = ((input.get("name") if input.get("name") is not None else row["name"]) or "").strip()
        if not name:
            raise ValueError("folder name required")
        parent_id = (row["parent_id"] or None) if "parentId" not in input else (input.get("parentId") or None)
        if parent_id:
            if parent_id == folder_id:
                raise ValueError("folder cannot be its own parent")
            if not self.db.execute("SELECT id FROM document_folders WHERE id = ? AND project_id = ?",
                                   (parent_id, row["project_id"])).fetchone():
                raise ValueError("parent folder not found")
            cursor = parent_id
            while cursor:
                current = self.db.execute("SELECT parent_id FROM document_folders WHERE id = ?", (cursor,)).fetchone()
                if not current:
                    break
                if current["parent_id"] == folder_id:
                    raise ValueError("cannot move folder into its descendant")
                cursor = current["parent_id"]
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "UPDATE document_folders SET name = ?, parent_id = ?, updated_at = ? WHERE id = ?",
            (name, parent_id, now, folder_id)
        )
        self.db.commit()
        return {"id": row["id"], "projectId": row["project_id"], "parentId": parent_id, "name": name}

    def delete_document_folder(self, folder_id: str) -> None:
        row = self.db.execute("SELECT * FROM document_folders WHERE id = ?", (folder_id,)).fetchone()
        if not row:
            raise ValueError("folder not found")
        with self.db:
            self.db.execute("UPDATE document_folders SET parent_id = ? WHERE parent_id = ?", (row["parent_id"] or None, folder_id))
            self.db.execute("UPDATE documents SET folder_id = ? WHERE folder_id = ?", (row["parent_id"] or None, folder_id))
            self.db.execute("DELETE FROM document_folders WHERE id = ?", (folder_id,))

    def move_document_folder(self, folder_id: str, parent_id, target_index=None) -> list[dict]:
        row = self.db.execute("SELECT * FROM document_folders WHERE id = ?", (folder_id,)).fetchone()
        if not row:
            raise ValueError("folder not found")
        if parent_id:
            if parent_id == folder_id:
                raise ValueError("folder cannot move into itself")
            if not self.db.execute("SELECT id FROM document_folders WHERE id = ? AND project_id = ?",
                                   (parent_id, row["project_id"])).fetchone():
                raise ValueError("parent folder not found")
            cursor = parent_id
            while cursor:
                current = self.db.execute("SELECT parent_id FROM document_folders WHERE id = ?", (cursor,)).fetchone()
                if not current:
                    break
                if current["parent_id"] == folder_id:
                    raise ValueError("folder cannot move into its descendant")
                cursor = current["parent_id"]
        old_parent = row["parent_id"] or None
        with self.db:
            siblings = [r["id"] for r in self.db.execute(
                "SELECT id FROM document_folders WHERE project_id = ? AND parent_id IS ? AND id <> ? ORDER BY position ASC, rowid ASC",
                (row["project_id"], parent_id, folder_id)
            ).fetchall()]
            if target_index is None:
                index = len(siblings)
            else:
                index = max(0, min(len(siblings), round(float(target_index))))
            siblings.insert(index, folder_id)
            now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
            self.db.execute("UPDATE document_folders SET parent_id = ?, updated_at = ? WHERE id = ?",
                            (parent_id, now, folder_id))
            for position, sibling in enumerate(siblings):
                self.db.execute("UPDATE document_folders SET position = ? WHERE id = ?", (position, sibling))
            if old_parent != parent_id:
                old_siblings = self.db.execute(
                    "SELECT id FROM document_folders WHERE project_id = ? AND parent_id IS ? ORDER BY position ASC, rowid ASC",
                    (row["project_id"], old_parent)
                ).fetchall()
                for position, item in enumerate(old_siblings):
                    self.db.execute("UPDATE document_folders SET position = ? WHERE id = ?", (position, item["id"]))
        return self.document_folders_list(row["project_id"])

    def control_sessions_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute(
            """SELECT s.id, s.project_id, s.title, s.mode, s.updated_at,
                      (SELECT COUNT(*) FROM control_messages m WHERE m.session_id = s.id) AS message_count,
                      (SELECT text FROM control_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS preview
               FROM control_sessions s WHERE s.project_id = ?
               ORDER BY s.updated_at DESC, s.rowid DESC""", (project_id,)
        ).fetchall()
        return [{
            "id": row["id"], "projectId": row["project_id"], "title": row["title"], "mode": row["mode"],
            "updatedAt": row["updated_at"], "messageCount": int(row["message_count"] or 0),
            "preview": row["preview"] or ""
        } for row in rows]

    def control_messages_list(self, session_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM control_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC", (session_id,)
        ).fetchall()
        result = []
        for row in rows:
            try:
                citations = json.loads(row["citations_json"] or "[]")
                if not isinstance(citations, list):
                    citations = []
            except Exception:
                citations = []
            result.append({
                "id": row["id"], "sessionId": row["session_id"], "role": row["role"], "text": row["text"],
                "mode": row["mode"], "citations": citations, "createdAt": row["created_at"],
                "requirementId": row["requirement_id"] or None, "versionId": row["version_id"] or None
            })
        return result

    def add_control_message(self, session_id: str, role: str, text: str, mode: str,
                            citations=None, requirement_id=None, version_id=None) -> dict:
        message_id = str(uuid.uuid4())
        now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        citations = citations or []
        requirement_id = requirement_id or None
        version_id = version_id or None
        self.db.execute(
            """INSERT INTO control_messages (id, session_id, role, text, mode, citations_json, requirement_id, version_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (message_id, session_id, role, text, mode, json.dumps(citations, ensure_ascii=False),
             requirement_id, version_id, now)
        )
        self.db.execute("UPDATE control_sessions SET updated_at = ? WHERE id = ?", (now, session_id))
        self.db.commit()
        return {
            "id": message_id, "sessionId": session_id, "role": role, "text": text, "mode": mode,
            "citations": citations, "createdAt": now, "requirementId": requirement_id, "versionId": version_id
        }

    def update_control_session_title(self, session_id: str, title: str) -> None:
        self.db.execute(
            "UPDATE control_sessions SET title = ? WHERE id = ? AND title = ?",
            (str(title or "")[:24], session_id, "新会话")
        )
        self.db.commit()

    def requirement_qa_messages(self, project_id: str, requirement_id: str) -> list[dict]:
        rows = self.db.execute(
            """SELECT m.* FROM control_messages m
               JOIN control_sessions s ON s.id = m.session_id
               WHERE s.project_id = ? AND m.requirement_id = ? AND m.mode = 'qa'
               ORDER BY m.created_at ASC, m.rowid ASC""", (project_id, requirement_id)
        ).fetchall()
        result = []
        for row in rows:
            try:
                citations = json.loads(row["citations_json"] or "[]")
                if not isinstance(citations, list):
                    citations = []
            except Exception:
                citations = []
            result.append({
                "id": row["id"], "sessionId": row["session_id"], "role": row["role"], "text": row["text"],
                "mode": row["mode"], "citations": citations, "createdAt": row["created_at"],
                "requirementId": row["requirement_id"] or None, "versionId": row["version_id"] or None
            })
        return result

    def requirement_qa_records(self, project_id: str, requirement_id: str) -> list[dict]:
        rows = self.db.execute(
            """SELECT * FROM requirement_qa WHERE project_id = ? AND requirement_id = ?
               ORDER BY created_at DESC, rowid DESC""", (project_id, requirement_id)
        ).fetchall()
        result = []
        for row in rows:
            try:
                citations = json.loads(row["citations_json"] or "[]")
                if not isinstance(citations, list):
                    citations = []
            except Exception:
                citations = []
            result.append({
                "id": row["id"], "requirementId": row["requirement_id"], "versionId": row["version_id"],
                "sessionId": row["session_id"], "question": row["question"], "answer": row["answer"],
                "citations": citations, "createdAt": row["created_at"]
            })
        return result

    def create_control_session(self, project_id: str, mode: str) -> dict:
        greetings = {
            "execute": "我是总控。当前是执行模式：常规创建、更新和生成会直接写入工作空间；只有删除、切换上下文等 P0 级操作需要进入沙箱确认。",
            "plan": "当前是计划模式：我会先拆解目标、步骤、影响范围和确认点，不会直接写入数据。",
            "qa": "当前是问答模式：我会基于当前项目知识库回答，并尽量给出处。"
        }
        if mode not in greetings:
            raise ValueError("invalid mode")
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        session_id = f"cs_{uuid.uuid4().hex[:16]}"
        self.db.execute(
            "INSERT INTO control_sessions (id, project_id, title, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            (session_id, project_id, "新会话", mode, now, now)
        )
        self.db.execute(
            """INSERT INTO control_messages (id, session_id, role, text, mode, citations_json, requirement_id, version_id, created_at)
               VALUES (?, ?, 'assistant', ?, ?, '[]', NULL, NULL, ?)""",
            (str(uuid.uuid4()), session_id, greetings[mode], mode, now)
        )
        self.db.commit()
        for session in self.control_sessions_list(project_id):
            if session["id"] == session_id:
                return session
        raise ValueError("session creation failed")

    def _control_session(self, session_id: str) -> dict:
        row = self.db.execute(
            """SELECT s.id, s.project_id, s.title, s.mode, s.updated_at,
                      (SELECT COUNT(*) FROM control_messages m WHERE m.session_id = s.id) AS message_count,
                      (SELECT text FROM control_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS preview
               FROM control_sessions s WHERE s.id = ?""", (session_id,)
        ).fetchone()
        if not row:
            raise ValueError("session not found")
        return {
            "id": row["id"], "projectId": row["project_id"], "title": row["title"], "mode": row["mode"],
            "updatedAt": row["updated_at"], "messageCount": int(row["message_count"] or 0),
            "preview": row["preview"] or ""
        }

    def set_control_session_mode(self, session_id: str, mode: str) -> dict:
        if mode not in ("execute", "plan", "qa"):
            raise ValueError("invalid mode")
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        cur = self.db.execute("UPDATE control_sessions SET mode = ?, updated_at = ? WHERE id = ?", (mode, now, session_id))
        if cur.rowcount == 0:
            raise ValueError("session not found")
        self.db.commit()
        return self._control_session(session_id)

    def control_session_stats(self, session_id: str) -> dict:
        turns = self.db.execute(
            "SELECT COUNT(*) FROM control_messages WHERE session_id = ? AND role = 'user'", (session_id,)
        ).fetchone()[0]
        u = self.db.execute(
            """SELECT COUNT(*) AS requests,
                      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                      COALESCE(SUM(total_tokens), 0) AS total_tokens,
                      COALESCE(SUM(CASE WHEN cache_reported = 1 THEN cached_prompt_tokens ELSE 0 END), 0) AS cached_prompt_tokens,
                      COALESCE(SUM(CASE WHEN cache_reported = 1 THEN 1 ELSE 0 END), 0) AS cache_reported_requests,
                      COALESCE(SUM(CASE WHEN cache_reported = 1 THEN prompt_tokens ELSE 0 END), 0) AS cache_eligible_prompt_tokens,
                      COALESCE(SUM(estimated_cost), 0) AS estimated_cost,
                      COALESCE(SUM(steps), 0) AS steps
               FROM model_usage WHERE session_id = ?""", (session_id,)
        ).fetchone()
        last = self.db.execute(
            """SELECT completion_tokens, duration_ms, context_tokens FROM model_usage
               WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1""", (session_id,)
        ).fetchone()
        prompt_tokens = u["prompt_tokens"] or 0
        cache_eligible = u["cache_eligible_prompt_tokens"] or 0
        cached = u["cached_prompt_tokens"] or 0
        return {
            "turns": turns, "steps": u["steps"] or 0, "requests": u["requests"] or 0,
            "promptTokens": prompt_tokens, "completionTokens": u["completion_tokens"] or 0,
            "totalTokens": u["total_tokens"] or 0, "cachedPromptTokens": cached,
            "cacheReportedRequests": u["cache_reported_requests"] or 0,
            "cacheHitRate": (cached / cache_eligible * 100) if cache_eligible > 0 else 0,
            "estimatedCost": u["estimated_cost"] or 0,
            "tokensPerSecond": ((last["completion_tokens"] or 0) / last["duration_ms"] * 1000)
                if last and (last["duration_ms"] or 0) > 0 else 0,
            "contextTokens": (last["context_tokens"] or 0) if last else 0
        }

    def control_model_requests(self, session_id: str, limit=100) -> list[dict]:
        count = max(1, min(500, int(limit or 100)))
        rows = self.db.execute(
            "SELECT * FROM model_request_usage WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            (session_id, count)
        ).fetchall()
        result = []
        for row in rows:
            item = {
                "id": row["id"], "projectId": row["project_id"], "sessionId": row["session_id"],
                "provider": row["provider"], "model": row["model"],
                "kind": "compaction" if row["kind"] == "compaction" else "conversation",
                "mode": row["mode"] or None, "stepIndex": row["step_index"],
                "promptTokens": row["prompt_tokens"], "completionTokens": row["completion_tokens"],
                "totalTokens": row["total_tokens"], "cachedPromptTokens": row["cached_prompt_tokens"],
                "cacheWriteTokens": row["cache_write_tokens"], "cacheReported": row["cache_reported"] == 1,
                "estimatedCost": row["estimated_cost"], "compacted": row["compacted"] == 1,
                "durationMs": row["duration_ms"], "createdAt": row["created_at"]
            }
            if "catalog_hash" in row.keys() and row["catalog_hash"]:
                item["catalogHash"] = row["catalog_hash"]
            if "catalog_format_version" in row.keys() and row["catalog_format_version"]:
                item["catalogFormatVersion"] = row["catalog_format_version"]
            result.append(item)
        return result

    def usage_stats(self, project_id=None) -> dict:
        if project_id:
            row = self.db.execute(
                """SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                          COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                          COALESCE(SUM(total_tokens), 0) AS total_tokens,
                          COALESCE(SUM(estimated_cost), 0) AS estimated_cost,
                          COALESCE(SUM(CASE WHEN cache_reported = 1 THEN cached_prompt_tokens ELSE 0 END), 0) AS cached_prompt_tokens,
                          COALESCE(SUM(CASE WHEN cache_reported = 1 THEN prompt_tokens ELSE 0 END), 0) AS cache_eligible
                   FROM model_usage WHERE project_id = ?""", (project_id,)
            ).fetchone()
        else:
            row = self.db.execute("""
                SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                       COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                       COALESCE(SUM(total_tokens), 0) AS total_tokens,
                       COALESCE(SUM(estimated_cost), 0) AS estimated_cost,
                       COALESCE(SUM(CASE WHEN cache_reported = 1 THEN cached_prompt_tokens ELSE 0 END), 0) AS cached_prompt_tokens,
                       COALESCE(SUM(CASE WHEN cache_reported = 1 THEN prompt_tokens ELSE 0 END), 0) AS cache_eligible
                FROM model_usage
            """).fetchone()
        result = {
            "requests": row["requests"], "promptTokens": row["prompt_tokens"],
            "completionTokens": row["completion_tokens"], "totalTokens": row["total_tokens"],
            "estimatedCost": row["estimated_cost"], "cachedPromptTokens": row["cached_prompt_tokens"]
        }
        if row["cache_eligible"] > 0:
            result["cacheHitRate"] = row["cached_prompt_tokens"] / row["cache_eligible"] * 100
        return result

    def set_prototype_annotations(self, project_id: str, enabled: bool) -> None:
        self.db.execute(
            "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (f"prototype_annotations:{project_id}", "1" if enabled else "0")
        )
        self.db.commit()

    def flow_cards_list(self, project_id: str) -> list[dict]:
        cards = self.db.execute(
            "SELECT * FROM flow_cards WHERE project_id = ? ORDER BY rowid ASC", (project_id,)
        ).fetchall()
        steps = self.db.execute("SELECT * FROM flow_steps ORDER BY position ASC").fetchall()
        return [{
            "id": card["id"], "title": card["title"], "summary": card["summary"],
            "steps": [{
                "id": step["id"], "position": step["position"], "label": step["label"],
                "kind": step["kind"], "note": step["note"]
            } for step in steps if step["card_id"] == card["id"]]
        } for card in cards]

    def skills_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute("SELECT * FROM skills WHERE project_id = ? ORDER BY rowid ASC", (project_id,)).fetchall()
        return [{
            "id": row["id"], "projectId": row["project_id"], "name": row["name"],
            "description": row["description"], "instructions": row["instructions"],
            "enabled": bool(row["enabled"]), "updatedAt": row["updated_at"]
        } for row in rows]

    def workflows_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute("SELECT * FROM workflows WHERE project_id = ? ORDER BY rowid ASC", (project_id,)).fetchall()
        result = []
        for row in rows:
            try:
                steps = json.loads(row["steps_json"] or "[]")
                if not isinstance(steps, list):
                    steps = []
            except Exception:
                steps = []
            result.append({
                "id": row["id"], "projectId": row["project_id"], "name": row["name"],
                "description": row["description"], "steps": steps, "enabled": bool(row["enabled"]),
                "triggerType": row["trigger_type"] or "manual", "triggerTime": row["trigger_time"] or "",
                "lastRunAt": row["last_run_at"] or "", "updatedAt": row["updated_at"]
            })
        return result

    def _skill(self, skill_id: str) -> dict:
        row = self.db.execute("SELECT * FROM skills WHERE id = ?", (skill_id,)).fetchone()
        if not row:
            raise ValueError("skill not found")
        return {
            "id": row["id"], "projectId": row["project_id"], "name": row["name"],
            "description": row["description"], "instructions": row["instructions"],
            "enabled": bool(row["enabled"]), "updatedAt": row["updated_at"]
        }

    def _record_capability_version(self, project_id: str, entity_type: str, entity_id: str, payload, source: str) -> None:
        max_no = self.db.execute(
            "SELECT COALESCE(MAX(version_no), 0) FROM capability_versions WHERE project_id = ? AND entity_type = ? AND entity_id = ?",
            (project_id, entity_type, entity_id)
        ).fetchone()[0]
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            """INSERT INTO capability_versions (id, project_id, entity_type, entity_id, version_no, payload_json, source, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (f"capv_{uuid.uuid4().hex[:16]}", project_id, entity_type, entity_id, int(max_no) + 1,
             json.dumps(payload, ensure_ascii=False), source, now)
        )

    def create_skill(self, project_id: str, input: dict) -> dict:
        name = (input.get("name") or "").strip()
        if not name:
            raise ValueError("skill name required")
        if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise ValueError("project not found")
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        skill_id = f"skill_{uuid.uuid4().hex[:16]}"
        self.db.execute(
            """INSERT INTO skills (id, project_id, name, description, instructions, enabled, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (skill_id, project_id, name, (input.get("description") or "").strip(),
             (input.get("instructions") or "").strip(), 0 if input.get("enabled") is False else 1, now, now)
        )
        skill = self._skill(skill_id)
        self._record_capability_version(project_id, "skill", skill_id, skill, "create")
        self.db.commit()
        return skill

    def update_skill(self, skill_id: str, input: dict) -> dict:
        row = self.db.execute("SELECT * FROM skills WHERE id = ?", (skill_id,)).fetchone()
        if not row:
            raise ValueError("skill not found")
        builtin = skill_id.startswith("builtin:skill:")
        if builtin and any(input.get(key) is not None for key in ("name", "description", "instructions")):
            raise ValueError("builtin skill fields cannot be edited")
        name = ((input.get("name") if input.get("name") is not None else row["name"]) or "").strip()
        if not name:
            raise ValueError("skill name required")
        description = input["description"] if input.get("description") is not None else row["description"]
        instructions = input["instructions"] if input.get("instructions") is not None else row["instructions"]
        enabled = row["enabled"] if input.get("enabled") is None else (1 if input["enabled"] else 0)
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "UPDATE skills SET name = ?, description = ?, instructions = ?, enabled = ?, updated_at = ? WHERE id = ?",
            (name, description, instructions, enabled, now, skill_id)
        )
        skill = self._skill(skill_id)
        self._record_capability_version(row["project_id"], "skill", skill_id, skill, "update")
        self.db.commit()
        return skill

    def delete_skill(self, skill_id: str) -> None:
        if not self.db.execute("SELECT id FROM skills WHERE id = ?", (skill_id,)).fetchone():
            raise ValueError("skill not found")
        if skill_id.startswith("builtin:skill:"):
            raise ValueError("builtin skill cannot be deleted")
        self.db.execute("DELETE FROM skills WHERE id = ?", (skill_id,))
        self.db.commit()

    def capability_versions_list(self, project_id: str, entity_type: str, entity_id: str) -> list[dict]:
        rows = self.db.execute(
            """SELECT * FROM capability_versions WHERE project_id = ? AND entity_type = ? AND entity_id = ?
               ORDER BY version_no DESC""", (project_id, entity_type, entity_id)
        ).fetchall()
        result = []
        for row in rows:
            try:
                payload = json.loads(row["payload_json"] or "{}")
                if not isinstance(payload, dict):
                    payload = {}
            except Exception:
                payload = {}
            result.append({
                "id": row["id"], "entityType": row["entity_type"], "entityId": row["entity_id"],
                "versionNo": row["version_no"], "payload": payload, "source": row["source"],
                "createdAt": row["created_at"]
            })
        return result

    def _workflow(self, workflow_id: str) -> dict:
        row = self.db.execute("SELECT project_id FROM workflows WHERE id = ?", (workflow_id,)).fetchone()
        if not row:
            raise ValueError("workflow not found")
        for item in self.workflows_list(row["project_id"]):
            if item["id"] == workflow_id:
                return item
        raise ValueError("workflow not found")

    def create_workflow(self, project_id: str, input: dict) -> dict:
        name = (input.get("name") or "").strip()
        if not name:
            raise ValueError("workflow name required")
        if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise ValueError("project not found")
        steps = [item for item in (input.get("steps") or []) if isinstance(item, str) and item.strip()]
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        workflow_id = f"workflow_{uuid.uuid4().hex[:16]}"
        self.db.execute(
            """INSERT INTO workflows (id, project_id, name, description, steps_json, enabled, trigger_type, trigger_time, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (workflow_id, project_id, name, (input.get("description") or "").strip(),
             json.dumps(steps, ensure_ascii=False), 0 if input.get("enabled") is False else 1,
             "daily" if input.get("triggerType") == "daily" else "manual", input.get("triggerTime") or "", now, now)
        )
        workflow = self._workflow(workflow_id)
        self._record_capability_version(project_id, "workflow", workflow_id, workflow, "create")
        self.db.commit()
        return workflow

    def update_workflow(self, workflow_id: str, input: dict) -> dict:
        row = self.db.execute("SELECT * FROM workflows WHERE id = ?", (workflow_id,)).fetchone()
        if not row:
            raise ValueError("workflow not found")
        name = ((input.get("name") if input.get("name") is not None else row["name"]) or "").strip()
        if not name:
            raise ValueError("workflow name required")
        if input.get("steps") is not None:
            raw_steps = input["steps"]
        else:
            try:
                raw_steps = json.loads(row["steps_json"] or "[]")
            except Exception:
                raw_steps = []
        steps = [item for item in raw_steps if isinstance(item, str) and item.strip()]
        enabled = row["enabled"] if input.get("enabled") is None else (1 if input["enabled"] else 0)
        trigger_type = row["trigger_type"] if input.get("triggerType") is None else (
            "daily" if input["triggerType"] == "daily" else "manual"
        )
        trigger_time = row["trigger_time"] if input.get("triggerTime") is None else input["triggerTime"]
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        description = input["description"] if input.get("description") is not None else row["description"]
        self.db.execute(
            """UPDATE workflows SET name = ?, description = ?, steps_json = ?, enabled = ?, trigger_type = ?, trigger_time = ?, updated_at = ?
               WHERE id = ?""",
            (name, description, json.dumps(steps, ensure_ascii=False), enabled, trigger_type, trigger_time, now, workflow_id)
        )
        workflow = self._workflow(workflow_id)
        self._record_capability_version(row["project_id"], "workflow", workflow_id, workflow, "update")
        self.db.commit()
        return workflow

    def delete_workflow(self, workflow_id: str) -> None:
        if not self.db.execute("SELECT id FROM workflows WHERE id = ?", (workflow_id,)).fetchone():
            raise ValueError("workflow not found")
        self.db.execute("DELETE FROM workflows WHERE id = ?", (workflow_id,))
        self.db.commit()

    def restore_capability_version(self, revision_id: str) -> dict:
        row = self.db.execute("SELECT * FROM capability_versions WHERE id = ?", (revision_id,)).fetchone()
        if not row:
            raise ValueError("capability revision not found")
        try:
            payload = json.loads(row["payload_json"] or "{}")
            if not isinstance(payload, dict):
                payload = {}
        except Exception:
            payload = {}
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        if row["entity_type"] == "skill":
            if row["entity_id"].startswith("builtin:skill:"):
                raise ValueError("builtin skill cannot be restored")
            skill = self.db.execute("SELECT * FROM skills WHERE id = ?", (row["entity_id"],)).fetchone()
            if not skill:
                raise ValueError("skill not found")
            self.db.execute(
                "UPDATE skills SET name = ?, description = ?, instructions = ?, enabled = ?, updated_at = ? WHERE id = ?",
                (str(payload.get("name") or skill["name"]), str(payload.get("description") or skill["description"]),
                 str(payload.get("instructions") or skill["instructions"]),
                 0 if payload.get("enabled") is False else 1, now, row["entity_id"])
            )
            nxt = self._skill(row["entity_id"])
            self._record_capability_version(row["project_id"], "skill", row["entity_id"], nxt, "restore")
            self.db.commit()
            return {"type": "skill", "id": row["entity_id"]}
        workflow = self.db.execute("SELECT * FROM workflows WHERE id = ?", (row["entity_id"],)).fetchone()
        if not workflow:
            raise ValueError("workflow not found")
        if isinstance(payload.get("steps"), list):
            steps = [str(item) for item in payload["steps"]]
        else:
            try:
                steps = json.loads(workflow["steps_json"] or "[]")
            except Exception:
                steps = []
        trigger_type = payload.get("triggerType") if payload.get("triggerType") in ("daily", "manual") else workflow["trigger_type"]
        trigger_time = payload.get("triggerTime") if isinstance(payload.get("triggerTime"), str) else workflow["trigger_time"]
        self.db.execute(
            """UPDATE workflows SET name = ?, description = ?, steps_json = ?, enabled = ?, trigger_type = ?, trigger_time = ?, updated_at = ?
               WHERE id = ?""",
            (str(payload.get("name") or workflow["name"]), str(payload.get("description") or workflow["description"]),
             json.dumps(steps, ensure_ascii=False), 0 if payload.get("enabled") is False else 1,
             trigger_type, trigger_time, now, row["entity_id"])
        )
        nxt = self._workflow(row["entity_id"])
        self._record_capability_version(row["project_id"], "workflow", row["entity_id"], nxt, "restore")
        self.db.commit()
        return {"type": "workflow", "id": row["entity_id"]}

    def _environment(self, env_id: str) -> dict:
        row = self.db.execute("SELECT * FROM project_environments WHERE id = ?", (env_id,)).fetchone()
        if not row:
            raise ValueError("environment not found")
        return {
            "id": row["id"], "projectId": row["project_id"], "name": row["name"], "kind": row["kind"],
            "baseUrl": row["base_url"], "isCurrent": row["is_current"] == 1
        }

    def create_environment(self, project_id: str, input: dict) -> dict:
        name = (input.get("name") or "").strip()
        if not name:
            raise ValueError("environment name required")
        if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise ValueError("project not found")
        existing = self.environments_list(project_id)
        make_current = input.get("isCurrent") is True or len(existing) == 0
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        env_id = f"env_{uuid.uuid4().hex[:16]}"
        if make_current:
            self.db.execute("UPDATE project_environments SET is_current = 0 WHERE project_id = ?", (project_id,))
        self.db.execute(
            """INSERT INTO project_environments (id, project_id, name, kind, base_url, is_current, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (env_id, project_id, name, input.get("kind") or "本地", (input.get("baseUrl") or "").strip(),
             1 if make_current else 0, now, now)
        )
        self.db.commit()
        return self._environment(env_id)

    def update_environment(self, env_id: str, input: dict) -> dict:
        row = self.db.execute("SELECT * FROM project_environments WHERE id = ?", (env_id,)).fetchone()
        if not row:
            raise ValueError("environment not found")
        name = ((input.get("name") if input.get("name") is not None else row["name"]) or "").strip()
        if not name:
            raise ValueError("environment name required")
        if input.get("isCurrent"):
            self.db.execute("UPDATE project_environments SET is_current = 0 WHERE project_id = ?", (row["project_id"],))
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        enabled = row["is_current"] if input.get("isCurrent") is None else (1 if input["isCurrent"] else 0)
        self.db.execute(
            "UPDATE project_environments SET name = ?, kind = ?, base_url = ?, is_current = ?, updated_at = ? WHERE id = ?",
            (name,
             input["kind"] if input.get("kind") is not None else row["kind"],
             input["baseUrl"] if input.get("baseUrl") is not None else row["base_url"],
             enabled, now, env_id)
        )
        self.db.commit()
        return self._environment(env_id)

    def delete_environment(self, env_id: str) -> None:
        row = self.db.execute("SELECT * FROM project_environments WHERE id = ?", (env_id,)).fetchone()
        if not row:
            raise ValueError("environment not found")
        count = self.db.execute("SELECT COUNT(*) FROM vault_entries WHERE environment_id = ?", (env_id,)).fetchone()[0]
        if count > 0:
            raise ValueError("environment has vault entries")
        self.db.execute("DELETE FROM project_environments WHERE id = ?", (env_id,))
        if row["is_current"]:
            nxt = self.db.execute(
                "SELECT id FROM project_environments WHERE project_id = ? ORDER BY rowid ASC LIMIT 1", (row["project_id"],)
            ).fetchone()
            if nxt:
                self.db.execute("UPDATE project_environments SET is_current = 1 WHERE id = ?", (nxt["id"],))
        self.db.commit()

    def version_split_candidates(self, project_id: str, source_version_id: str) -> list[dict]:
        source = self.db.execute(
            "SELECT * FROM versions WHERE id = ? AND project_id = ?", (source_version_id, project_id)
        ).fetchone()
        if not source:
            raise ValueError("source version not found")
        rows = self.db.execute(
            """SELECT rp.id, rp.title, rp.status, rp.version_id AS point_version_id,
                      r.id AS requirement_id, r.title AS requirement_title, r.version_label AS requirement_version_label
               FROM requirement_points rp JOIN requirements r ON r.id = rp.requirement_id
               WHERE r.project_id = ? AND (rp.version_id = ? OR (rp.version_id IS NULL AND r.version_id = ?))
               ORDER BY r.created_at ASC, rp.position ASC, rp.rowid ASC""",
            (project_id, source_version_id, source_version_id)
        ).fetchall()
        grouped = {}
        for row in rows:
            group = grouped.get(row["requirement_id"])
            if not group:
                group = {
                    "requirementId": row["requirement_id"], "requirementTitle": row["requirement_title"],
                    "requirementVersionLabel": row["requirement_version_label"], "points": []
                }
                grouped[row["requirement_id"]] = group
            group["points"].append({
                "id": row["id"], "title": row["title"], "status": row["status"], "versionLabel": source["label"]
            })
        return list(grouped.values())

    def version_splits_list(self, project_id: str, limit=10) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM version_splits WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            (project_id, int(limit or 10))
        ).fetchall()
        result = []
        for row in rows:
            try:
                raw_points = json.loads(row["points_json"] or "[]")
                if not isinstance(raw_points, list):
                    raw_points = []
            except Exception:
                raw_points = []
            points = []
            for item in raw_points:
                point = item if isinstance(item, dict) else {}
                points.append({
                    "requirementId": point.get("requirementId") or "", "requirementTitle": point.get("requirementTitle") or "",
                    "pointId": point.get("pointId") or "", "pointTitle": point.get("pointTitle") or ""
                })
            result.append({
                "id": row["id"], "projectId": row["project_id"], "fromVersionId": row["from_version_id"],
                "fromLabel": row["from_label"], "toVersionId": row["to_version_id"],
                "toLabel": row["to_label"], "points": points, "createdAt": row["created_at"]
            })
        return result

    def environments_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM project_environments WHERE project_id = ? ORDER BY rowid ASC", (project_id,)
        ).fetchall()
        return [{
            "id": row["id"], "projectId": row["project_id"], "name": row["name"], "kind": row["kind"],
            "baseUrl": row["base_url"], "isCurrent": row["is_current"] == 1
        } for row in rows]

    def sandbox_items_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM sandbox_items WHERE project_id = ? ORDER BY created_at DESC", (project_id,)
        ).fetchall()
        result = []
        for row in rows:
            def parse(value):
                if value is None:
                    return None
                try:
                    return json.loads(value)
                except Exception:
                    return value
            item = {
                "id": row["id"], "type": row["type"], "title": row["title"], "status": row["status"],
                "description": row["description"], "payload": parse(row["payload_json"]),
                "result": parse(row["result_json"]), "createdAt": row["created_at"],
                "sessionId": row["session_id"]
            }
            for key, column in (("turnId", "turn_id"), ("toolCallId", "tool_call_id"),
                                ("sideEffectClass", "side_effect_class"), ("confirmedAt", "confirmed_at"),
                                ("finishedAt", "finished_at"), ("localUserLabel", "local_user_label"),
                                ("errorCode", "error_code")):
                if column in row.keys() and row[column]:
                    item[key] = row[column]
            if "step" in row.keys() and row["step"]:
                item["step"] = row["step"]
            result.append(item)
        return result

    def mcp_servers_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM mcp_servers WHERE project_id = ? ORDER BY rowid ASC", (project_id,)
        ).fetchall()
        result = []
        for row in rows:
            def parse(value, fallback):
                try:
                    parsed = json.loads(value or "")
                    return parsed if isinstance(parsed, type(fallback)) else fallback
                except Exception:
                    return fallback
            result.append({
                "id": row["id"], "projectId": row["project_id"], "name": row["name"],
                "transport": row["transport"], "command": row["command"],
                "args": parse(row["args_json"], []), "env": parse(row["env_json"], {}),
                "allowedTools": parse(row["allowed_tools_json"], []),
                "enabled": bool(row["enabled"]), "updatedAt": row["updated_at"]
            })
        return result

    def create_mcp_server(self, project_id: str, input: dict) -> dict:
        name = (input.get("name") or "").strip()
        if not name:
            raise ValueError("MCP name required")
        if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise ValueError("project not found")
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        server_id = f"mcp_{uuid.uuid4().hex[:16]}"
        transport = input.get("transport") if input.get("transport") in ("sse", "http") else "stdio"
        args = [item for item in (input.get("args") or []) if isinstance(item, str) and item.strip()]
        self.db.execute(
            """INSERT INTO mcp_servers (id, project_id, name, transport, command, args_json, env_json, allowed_tools_json, enabled, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (server_id, project_id, name, transport, (input.get("command") or "").strip(),
             json.dumps(args, ensure_ascii=False), json.dumps(input.get("env") or {}, ensure_ascii=False),
             json.dumps(input.get("allowedTools") or [], ensure_ascii=False),
             0 if input.get("enabled") is False else 1, now, now)
        )
        self.db.commit()
        for item in self.mcp_servers_list(project_id):
            if item["id"] == server_id:
                return item
        raise ValueError("MCP server creation failed")

    def update_mcp_server(self, server_id: str, input: dict) -> dict:
        row = self.db.execute("SELECT * FROM mcp_servers WHERE id = ?", (server_id,)).fetchone()
        if not row:
            raise ValueError("MCP server not found")
        name = ((input.get("name") if input.get("name") is not None else row["name"]) or "").strip()
        if not name:
            raise ValueError("MCP name required")
        transport = input.get("transport") if input.get("transport") in ("sse", "http") else (
            "stdio" if input.get("transport") else row["transport"]
        )
        try:
            old_args = json.loads(row["args_json"] or "[]")
            old_env = json.loads(row["env_json"] or "{}")
            old_tools = json.loads(row["allowed_tools_json"] or "[]")
        except Exception:
            old_args, old_env, old_tools = [], {}, []
        if input.get("args") is not None:
            args = [item for item in input["args"] if isinstance(item, str) and item.strip()]
        else:
            args = [item for item in old_args if isinstance(item, str) and item.strip()]
        env = input["env"] if input.get("env") is not None else old_env
        tools = input["allowedTools"] if input.get("allowedTools") is not None else old_tools
        enabled = row["enabled"] if input.get("enabled") is None else (1 if input["enabled"] else 0)
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            """UPDATE mcp_servers SET name = ?, transport = ?, command = ?, args_json = ?, env_json = ?, allowed_tools_json = ?,
               enabled = ?, updated_at = ? WHERE id = ?""",
            (name, transport, input["command"] if input.get("command") is not None else row["command"],
             json.dumps(args, ensure_ascii=False), json.dumps(env, ensure_ascii=False),
             json.dumps(tools, ensure_ascii=False), enabled, now, server_id)
        )
        self.db.commit()
        for item in self.mcp_servers_list(row["project_id"]):
            if item["id"] == server_id:
                return item
        raise ValueError("MCP server not found")

    def delete_mcp_server(self, server_id: str) -> None:
        if not self.db.execute("SELECT id FROM mcp_servers WHERE id = ?", (server_id,)).fetchone():
            raise ValueError("MCP server not found")
        self.db.execute("DELETE FROM mcp_servers WHERE id = ?", (server_id,))
        self.db.commit()

    def vault_entries_list(self, project_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM vault_entries WHERE project_id = ? ORDER BY rowid ASC", (project_id,)
        ).fetchall()
        result = []
        for row in rows:
            try:
                domains = json.loads(row["allowed_domains_json"] or "[]")
                if not isinstance(domains, list):
                    domains = []
            except Exception:
                domains = []
            result.append({
                "id": row["id"], "projectId": row["project_id"], "environmentId": row["environment_id"],
                "site": row["site"], "url": row["url"], "username": row["username"], "note": row["note"],
                "strength": row["strength"], "hasPassword": bool(row["password_encrypted"]),
                "passwordUpdatedAt": row["password_updated_at"] or "",
                "allowReveal": row["allow_reveal"] != 0, "allowCopy": row["allow_copy"] != 0,
                "allowAutoFill": row["allow_auto_fill"] != 0, "allowedDomains": domains,
                "updatedAt": row["updated_at"]
            })
        return result

    def delete_vault_entry(self, entry_id: str) -> None:
        row = self.db.execute("SELECT id, project_id, site FROM vault_entries WHERE id = ?", (entry_id,)).fetchone()
        if not row:
            raise ValueError("vault entry not found")
        self.db.execute("DELETE FROM vault_entries WHERE id = ?", (entry_id,))
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "INSERT INTO vault_audit (id, project_id, entry_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (f"vaudit_{uuid.uuid4().hex[:16]}", row["project_id"], entry_id, "删除条目", row["site"], now)
        )
        self.db.commit()

    def board_columns_list(self, project_id: str) -> list[dict]:
        columns = [("clarify", "待澄清"), ("solution", "方案中"), ("review", "待评审"), ("done", "已完成")]
        rows = self.db.execute(
            "SELECT * FROM board_cards WHERE project_id = ? ORDER BY position ASC", (project_id,)
        ).fetchall()
        return [{
            "id": col_id, "name": name,
            "cards": [{
                "id": row["id"], "columnId": row["column_id"], "title": row["title"],
                "tag": row["tag"], "owner": row["owner"], "note": row["note"]
            } for row in rows if row["column_id"] == col_id]
        } for col_id, name in columns]

    def create_board_card(self, project_id: str, input: dict) -> list[dict]:
        columns = ("clarify", "solution", "review", "done")
        column_id = input.get("columnId")
        if column_id not in columns:
            raise ValueError("invalid column")
        title = (input.get("title") or "").strip()
        if not title:
            raise ValueError("card title required")
        if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise ValueError("project not found")
        max_pos = self.db.execute(
            "SELECT COALESCE(MAX(position), -1) FROM board_cards WHERE project_id = ? AND column_id = ?",
            (project_id, column_id)
        ).fetchone()[0]
        self.db.execute(
            "INSERT INTO board_cards (id, project_id, column_id, title, tag, owner, note, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (f"bc_{uuid.uuid4().hex[:16]}", project_id, column_id, title,
             (input.get("tag") or "").strip() or "主题", (input.get("owner") or "").strip() or "我",
             (input.get("note") or "").strip(), int(max_pos) + 1)
        )
        self.db.commit()
        return self.board_columns_list(project_id)

    def update_board_card(self, card_id: str, input: dict) -> list[dict]:
        row = self.db.execute("SELECT * FROM board_cards WHERE id = ?", (card_id,)).fetchone()
        if not row:
            raise ValueError("board card not found")
        title = ((input.get("title") if input.get("title") is not None else row["title"]) or "").strip()
        if not title:
            raise ValueError("card title required")
        self.db.execute(
            "UPDATE board_cards SET title = ?, tag = ?, owner = ?, note = ? WHERE id = ?",
            (title, input["tag"] if input.get("tag") is not None else row["tag"],
             input["owner"] if input.get("owner") is not None else row["owner"],
             input["note"] if input.get("note") is not None else row["note"], card_id)
        )
        self.db.commit()
        return self.board_columns_list(row["project_id"])

    def delete_board_card(self, card_id: str) -> list[dict]:
        row = self.db.execute("SELECT project_id FROM board_cards WHERE id = ?", (card_id,)).fetchone()
        if not row:
            raise ValueError("board card not found")
        self.db.execute("DELETE FROM board_cards WHERE id = ?", (card_id,))
        self.db.commit()
        return self.board_columns_list(row["project_id"])

    def move_board_card(self, card_id: str, target_column_id: str, target_index=None) -> list[dict]:
        columns = ("clarify", "solution", "review", "done")
        if target_column_id not in columns:
            raise ValueError("invalid target column")
        card = self.db.execute("SELECT * FROM board_cards WHERE id = ?", (card_id,)).fetchone()
        if not card:
            raise ValueError("board card not found")
        with self.db:
            target = [r["id"] for r in self.db.execute(
                """SELECT id FROM board_cards WHERE project_id = ? AND column_id = ? AND id <> ?
                   ORDER BY position ASC, rowid ASC""", (card["project_id"], target_column_id, card_id)
            ).fetchall()]
            if target_index is None:
                index = len(target)
            else:
                index = max(0, min(len(target), round(float(target_index))))
            target.insert(index, card_id)
            self.db.execute("UPDATE board_cards SET column_id = ? WHERE id = ?", (target_column_id, card_id))
            for position, item in enumerate(target):
                self.db.execute("UPDATE board_cards SET position = ? WHERE id = ?", (position, item))
            if card["column_id"] != target_column_id:
                source = self.db.execute(
                    "SELECT id FROM board_cards WHERE project_id = ? AND column_id = ? ORDER BY position ASC, rowid ASC",
                    (card["project_id"], card["column_id"])
                ).fetchall()
                for position, item in enumerate(source):
                    self.db.execute("UPDATE board_cards SET position = ? WHERE id = ?", (position, item["id"]))
        return self.board_columns_list(card["project_id"])

    def delivery_templates_list(self, project_id: str) -> dict:
        raw = self.db.execute(
            "SELECT value FROM settings WHERE key = ?", (f"delivery_templates:{project_id}",)
        ).fetchone()
        try:
            templates = json.loads(raw["value"]) if raw and raw["value"] else []
            if not isinstance(templates, list):
                templates = []
        except Exception:
            templates = []
        def order(kind):
            weight = {"active": 0, "candidate": 1}
            selected = [dict(item) for item in templates if isinstance(item, dict) and item.get("kind") == kind]
            selected.sort(key=lambda item: (weight.get(item.get("status"), 2), -(item.get("version") or 0),
                                             str(item.get("updatedAt") or "")))
            return selected
        return {"brp": order("brp"), "prd": order("prd")}

    def mcp_audit_page(self, project_id: str, page=1, page_size=10) -> dict:
        size = min(100, max(1, int(page_size or 10)))
        total = self.db.execute("SELECT COUNT(*) FROM mcp_audit WHERE project_id = ?", (project_id,)).fetchone()[0]
        pages = max(1, (total + size - 1) // size)
        current = min(max(1, int(page or 1)), pages)
        rows = self.db.execute(
            """SELECT * FROM mcp_audit WHERE project_id = ?
               ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?""",
            (project_id, size, (current - 1) * size)
        ).fetchall()
        items = []
        for row in rows:
            try:
                args = json.loads(row["args_json"])
            except Exception:
                args = row["args_json"]
            items.append({
                "id": row["id"], "serverId": row["server_id"], "serverName": row["server_name"],
                "toolName": row["tool_name"], "args": args, "result": row["result_text"],
                "createdAt": row["created_at"]
            })
        return {"items": items, "total": total, "page": current, "pageSize": size}

    def vault_audit_page(self, project_id: str, page=1, page_size=10) -> dict:
        size = min(100, max(1, int(page_size or 10)))
        total = self.db.execute("SELECT COUNT(*) FROM vault_audit WHERE project_id = ?", (project_id,)).fetchone()[0]
        pages = max(1, (total + size - 1) // size)
        current = min(max(1, int(page or 1)), pages)
        rows = self.db.execute(
            """SELECT * FROM vault_audit WHERE project_id = ?
               ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?""",
            (project_id, size, (current - 1) * size)
        ).fetchall()
        return {
            "items": [{
                "id": row["id"], "entryId": row["entry_id"], "action": row["action"],
                "detail": row["detail"], "createdAt": row["created_at"]
            } for row in rows],
            "total": total, "page": current, "pageSize": size
        }

    def set_requirement_document(self, requirement_id: str, document_id: str, linked: bool) -> None:
        req = self.db.execute("SELECT project_id FROM requirements WHERE id = ?", (requirement_id,)).fetchone()
        if not req:
            raise ValueError("requirement not found")
        doc = self.db.execute("SELECT project_id FROM documents WHERE id = ?", (document_id,)).fetchone()
        if not doc or doc["project_id"] != req["project_id"]:
            raise ValueError("document does not belong to the same project")
        if linked:
            self.db.execute(
                "INSERT OR IGNORE INTO requirement_documents (requirement_id, document_id, created_at) VALUES (?, ?, ?)",
                (requirement_id, document_id, time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z")
            )
        else:
            self.db.execute(
                "DELETE FROM requirement_documents WHERE requirement_id = ? AND document_id = ?",
                (requirement_id, document_id)
            )
        self.db.commit()

    def delete_requirement(self, requirement_id: str) -> None:
        if not self.db.execute("SELECT id FROM requirements WHERE id = ?", (requirement_id,)).fetchone():
            raise ValueError("requirement not found")
        with self.db:
            self.db.execute("DELETE FROM requirement_points WHERE requirement_id = ?", (requirement_id,))
            self.db.execute("DELETE FROM requirement_documents WHERE requirement_id = ?", (requirement_id,))
            self.db.execute("DELETE FROM requirements WHERE id = ?", (requirement_id,))

    def delete_document(self, document_id: str) -> None:
        if not self.db.execute("SELECT id FROM documents WHERE id = ?", (document_id,)).fetchone():
            raise ValueError("document not found")
        with self.db:
            self.db.execute("DELETE FROM requirement_documents WHERE document_id = ?", (document_id,))
            self.db.execute("DELETE FROM documents WHERE id = ?", (document_id,))

    def _document_summary(self, row) -> dict:
        return {
            "id": row["id"], "projectId": row["project_id"], "title": row["title"], "type": row["type"],
            "status": row["status"], "updatedAt": row["updated_at"], "size": row["size"], "content": row["content"],
            "folderId": row["folder_id"], "enabled": bool(row["enabled"]),
            **({"filePath": row["file_path"]} if row["file_path"] else {}),
            **({"mimeType": row["mime_type"]} if row["mime_type"] else {}),
            "businessUnitId": row["business_unit_id"], "versionId": row["version_id"]
        }

    def _record_document_version(self, row, source: str) -> None:
        max_no = self.db.execute(
            "SELECT COALESCE(MAX(version_no), 0) FROM document_versions WHERE document_id = ?", (row["id"],)
        ).fetchone()[0]
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            """INSERT INTO document_versions (id, project_id, document_id, version_no, title, type, status, content, folder_id, source, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (f"dv_{uuid.uuid4().hex[:16]}", row["project_id"], row["id"], int(max_no) + 1,
             row["title"], row["type"], row["status"], row["content"], row["folder_id"], source, now)
        )

    def create_document(self, project_id: str, input: dict) -> dict:
        title = (input.get("title") or "").strip()
        if not title:
            raise ValueError("document title required")
        content = (input.get("content") or "").strip()
        folder_id = input.get("folderId") or None
        business_unit_id = input.get("businessUnitId") or None
        version_id = input.get("versionId") or None
        if input.get("autoClassify") or business_unit_id or version_id:
            context = self.resolve_document_context(project_id, {
                "businessUnitId": business_unit_id, "versionId": version_id,
            })
            folder_id = context["folderId"] if input.get("autoClassify") else (folder_id or context["folderId"])
            business_unit_id = context["businessUnitId"]
            version_id = context["versionId"]
        elif folder_id and not self.db.execute(
            "SELECT id FROM document_folders WHERE id = ? AND project_id = ?", (folder_id, project_id)
        ).fetchone():
            raise ValueError("folder not found")
        doc_id = f"doc_{uuid.uuid4().hex[:16]}"
        size = f"{max(0.1, len(content) / 1024):.1f} KB"
        enabled = 1 if input.get("enabled") is True else 0
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            """INSERT INTO documents (id, project_id, title, type, status, updated_at, size, content, folder_id, enabled,
               file_path, mime_type, business_unit_id, version_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (doc_id, project_id, title, input.get("type") or "项目", input.get("status") or "草稿", "刚刚", size,
             content or "（空白文档）", folder_id, enabled, input.get("filePath"), input.get("mimeType"),
             business_unit_id, version_id, now)
        )
        row = self.db.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
        self._record_document_version(row, "create")
        self.db.commit()
        return self._document_summary(row)

    def document_versions_list(self, document_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM document_versions WHERE document_id = ? ORDER BY version_no DESC", (document_id,)
        ).fetchall()
        return [{
            "id": row["id"], "documentId": row["document_id"], "versionNo": row["version_no"],
            "title": row["title"], "type": row["type"], "status": row["status"],
            "content": row["content"], "source": row["source"], "createdAt": row["created_at"]
        } for row in rows]

    def restore_document_version(self, revision_id: str) -> dict:
        row = self.db.execute("SELECT * FROM document_versions WHERE id = ?", (revision_id,)).fetchone()
        if not row:
            raise ValueError("document revision not found")
        content = row["content"] or ""
        size = f"{max(0.1, len(content) / 1024):.1f} KB"
        self.db.execute(
            """UPDATE documents SET title = ?, type = ?, status = ?, content = ?, size = ?, folder_id = ?, updated_at = ?
               WHERE id = ?""",
            (row["title"], row["type"], row["status"], content, size, row["folder_id"], "今天", row["document_id"])
        )
        nxt = self.db.execute("SELECT * FROM documents WHERE id = ?", (row["document_id"],)).fetchone()
        self._record_document_version(nxt, "restore")
        self.db.commit()
        return self._document_summary(nxt)

    def update_document(self, document_id: str, input: dict) -> dict:
        row = self.db.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
        if not row:
            raise ValueError("document not found")
        title = ((input.get("title") if input.get("title") is not None else row["title"]) or "").strip()
        if not title:
            raise ValueError("document title required")
        content = input["content"] if input.get("content") is not None else row["content"]
        if input.get("folderId"):
            if not self.db.execute("SELECT id FROM document_folders WHERE id = ? AND project_id = ?",
                                   (input["folderId"], row["project_id"])).fetchone():
                raise ValueError("folder not found")
        size = f"{max(0.1, len(content) / 1024):.1f} KB"
        enabled = row["enabled"] if input.get("enabled") is None else (1 if input["enabled"] else 0)
        self.db.execute(
            """UPDATE documents SET title = ?, type = ?, status = ?, content = ?, size = ?, folder_id = ?,
               enabled = ?, business_unit_id = ?, version_id = ?, updated_at = ? WHERE id = ?""",
            (title,
             input["type"] if input.get("type") is not None else row["type"],
             input["status"] if input.get("status") is not None else row["status"],
             content, size,
             row["folder_id"] if "folderId" not in input else input.get("folderId"),
             enabled,
             row["business_unit_id"] if "businessUnitId" not in input else input.get("businessUnitId"),
             row["version_id"] if "versionId" not in input else input.get("versionId"),
             "今天", document_id)
        )
        nxt = self.db.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
        self._record_document_version(nxt, "update")
        self.db.commit()
        return self._document_summary(nxt)

    def save_requirement_plan(self, requirement_id: str, input: dict) -> None:
        if not self.db.execute("SELECT id FROM requirements WHERE id = ?", (requirement_id,)).fetchone():
            raise ValueError("requirement not found")
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "UPDATE requirements SET effort_hours = ?, actual_hours = ?, due_date = ?, delivery_note = ?, updated_at = ? WHERE id = ?",
            (max(0.0, float(input.get("effortHours") or 0)),
             max(0.0, float(input.get("actualHours") or 0)),
             (input.get("dueDate") or "").strip(),
             (input.get("deliveryNote") or "").strip(), now, requirement_id)
        )
        self.db.commit()

    def update_requirement(self, requirement_id: str, input: dict) -> None:
        row = self.db.execute("SELECT * FROM requirements WHERE id = ?", (requirement_id,)).fetchone()
        if not row:
            raise ValueError("requirement not found")
        title = ((input.get("title") if input.get("title") is not None else row["title"]) or "").strip()
        if not title:
            raise ValueError("requirement title required")
        version = None
        if input.get("versionId"):
            version = self.db.execute(
                "SELECT * FROM versions WHERE id = ? AND project_id = ?", (input["versionId"], row["project_id"])
            ).fetchone()
            if not version:
                raise ValueError("invalid version")
        version_label = version["label"] if version else row["version_label"]
        business_unit_id = (
            input.get("businessUnitId") if input.get("businessUnitId") is not None
            else (row["business_unit_id"] or (version["business_unit_id"] if version else "") or "")
        )
        summary = input.get("summary") if input.get("summary") is not None else row["summary"]
        priority = input.get("priority") if input.get("priority") is not None else row["priority"]
        refine = input.get("refineStatus") if input.get("refineStatus") is not None else row["refine_status"]
        delivery = input.get("deliveryStatus") if input.get("deliveryStatus") is not None else row["delivery_status"]
        design = input.get("designStatus") if input.get("designStatus") is not None else (row["design_status"] or "待确认")
        changes = []
        if title != row["title"]:
            changes.append(f"标题：{row['title']} → {title}")
        if summary != row["summary"]:
            changes.append("补充或修改需求描述")
        if version_label != row["version_label"]:
            changes.append(f"版本：{row['version_label']} → {version_label}")
        if priority != row["priority"]:
            changes.append(f"优先级：{row['priority']} → {priority}")
        if refine != row["refine_status"]:
            changes.append(f"完善状态：{row['refine_status']} → {refine}")
        if delivery != row["delivery_status"]:
            changes.append(f"交付状态：{row['delivery_status']} → {delivery}")
        if design != (row["design_status"] or "待确认"):
            changes.append("更新设计状态")
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            """UPDATE requirements SET title = ?, summary = ?, version_label = ?, version_id = ?, business_unit_id = ?,
               priority = ?, refine_status = ?, delivery_status = ?, design_status = ?, updated_at = ? WHERE id = ?""",
            (title, summary, version_label, version["id"] if version else row["version_id"], business_unit_id,
             priority, refine, delivery, design, now, requirement_id)
        )
        if changes:
            self.db.execute(
                "INSERT INTO requirement_history (id, requirement_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?)",
                (f"rh_{uuid.uuid4().hex[:16]}", requirement_id, "变更", "；".join(changes), now)
            )
        self.db.commit()

    def _insert_requirement_history(self, requirement_id: str, kind: str, content: str) -> None:
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "INSERT INTO requirement_history (id, requirement_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?)",
            (f"rh_{uuid.uuid4().hex[:16]}", requirement_id, kind, content, now)
        )

    def confirm_requirement_design(self, requirement_id: str) -> None:
        row = self.db.execute("SELECT * FROM requirements WHERE id = ?", (requirement_id,)).fetchone()
        if not row:
            raise ValueError("requirement not found")
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "UPDATE requirements SET design_status = '已确认', refine_status = CASE WHEN refine_status = '已完善' THEN refine_status ELSE '已完善' END, updated_at = ? WHERE id = ?",
            (now, requirement_id)
        )
        self._insert_requirement_history(requirement_id, "设计确认", "需求设计已确认")
        self.db.commit()

    def save_requirement_design(self, requirement_id: str, input: dict) -> None:
        row = self.db.execute("SELECT * FROM requirements WHERE id = ?", (requirement_id,)).fetchone()
        if not row:
            raise ValueError("requirement not found")
        flow_text = (row["design_flow"] or "") if input.get("designFlow") is None else input["designFlow"].strip()
        if input.get("designFlows") is None:
            flows = [item.strip() for item in re.split(r"→|\r?\n", flow_text) if item.strip()]
        else:
            flows = [str(item).strip() for item in input["designFlows"] if str(item).strip()]
        if input.get("designImpacts") is None:
            try:
                raw_impacts = json.loads(row["design_impacts_json"] or "[]")
            except Exception:
                raw_impacts = []
            impacts = [{
                "dimension": str(item.get("dimension") or ""),
                "detail": str(item.get("detail") or ""),
                "status": str(item.get("status") or "待确认")
            } for item in raw_impacts if isinstance(item, dict)]
        else:
            impacts = [{
                "dimension": str(item.get("dimension") or "").strip(),
                "detail": str(item.get("detail") or "").strip(),
                "status": (str(item.get("status")) if item.get("status") is not None else "待确认").strip()
            } for item in input["designImpacts"]]
        stored_flow = " → ".join(flows) if input.get("designFlows") is not None and input.get("designFlow") is None else flow_text
        note = (row["design_note"] or "") if input.get("designNote") is None else input["designNote"].strip()
        logic = (row["design_logic"] or "") if input.get("designLogic") is None else input["designLogic"].strip()
        status = input.get("designStatus") or row["design_status"] or "待确认"
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            """UPDATE requirements SET design_flow = ?, design_note = ?, design_logic = ?, design_impacts_json = ?,
               design_flows_json = ?, design_status = ?, updated_at = ? WHERE id = ?""",
            (stored_flow, note, logic, json.dumps(impacts, ensure_ascii=False),
             json.dumps(flows, ensure_ascii=False), status, now, requirement_id)
        )
        self._insert_requirement_history(requirement_id, "设计", "保存了需求设计、影响范围与关键流程")
        self.db.commit()

    def append_requirement_history(self, requirement_id: str, kind: str, content: str) -> None:
        if not self.db.execute("SELECT id FROM requirements WHERE id = ?", (requirement_id,)).fetchone():
            raise ValueError("requirement not found")
        clean = (content or "").strip()
        if not clean:
            raise ValueError("history content required")
        self._insert_requirement_history(requirement_id, kind or "记录", clean)
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute("UPDATE requirements SET updated_at = ? WHERE id = ?", (now, requirement_id))
        self.db.commit()

    def save_requirement_prototype(self, requirement_id: str, input: dict) -> None:
        if not self.db.execute("SELECT id FROM requirements WHERE id = ?", (requirement_id,)).fetchone():
            raise ValueError("requirement not found")
        pages = []
        for index, page in enumerate(input.get("pages") or []):
            pages.append({
                "id": page.get("id") or f"page-{index + 1}",
                "title": page.get("title") or f"页面 {index + 1}",
                "description": page.get("description") or ""
            })
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self.db.execute(
            "UPDATE requirements SET prototype_draft = ?, prototype_pages_json = ?, updated_at = ? WHERE id = ?",
            ((input.get("draft") or "").strip(), json.dumps(pages, ensure_ascii=False), now, requirement_id)
        )
        self._insert_requirement_history(requirement_id, "原型", f"更新原型草稿（{len(pages)} 个页面）")
        self.db.commit()

    def create_requirement(self, project_id: str, input: dict) -> dict:
        title = (input.get("title") or "").strip()
        if not title:
            raise ValueError("requirement title required")
        version = self.db.execute(
            "SELECT * FROM versions WHERE id = ? AND project_id = ?", (input.get("versionId", ""), project_id)
        ).fetchone()
        if not version:
            raise ValueError("invalid version")
        raw_no = (input.get("requirementNo") or "").strip()
        req_no = raw_no.upper() if raw_no else ""
        if raw_no and (len(req_no) > 32 or not re.fullmatch(r"[A-Z0-9._\-/]+", req_no)):
            raise ValueError("invalid requirement number")
        if req_no and self.db.execute(
            "SELECT id FROM requirements WHERE project_id = ? AND requirement_no = ? COLLATE NOCASE LIMIT 1",
            (project_id, req_no)
        ).fetchone():
            raise ValueError("requirement number already exists")
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        req_id = f"req_{uuid.uuid4().hex[:16]}"
        self.db.execute(
            """INSERT INTO requirements (
                 id, requirement_no, project_id, title, summary, version_label, priority, refine_status,
                 delivery_status, version_id, business_unit_id, design_status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (req_id, req_no, project_id, title, (input.get("summary") or "").strip() or "由工作台创建的需求。",
             version["label"], input.get("priority") or "P1", "待完善", "待设计", version["id"],
             input.get("businessUnitId") or version["business_unit_id"], "待确认", now, now)
        )
        self._insert_requirement_history(req_id, "创建", f"创建需求：{title}")
        self.db.commit()
        return {"requirementId": req_id}

    def update_business_unit(self, unit_id: str, input: dict) -> dict:
        columns = {"name": "name", "description": "description", "owner": "owner", "status": "status"}
        sets, values = [], []
        for key, column in columns.items():
            if key in input and input[key] is not None:
                sets.append(f"{column} = ?")
                values.append(input[key])
        if sets:
            values.append(unit_id)
            cur = self.db.execute(f"UPDATE business_units SET {', '.join(sets)} WHERE id = ?", values)
            self.db.commit()
            if cur.rowcount == 0:
                raise ValueError("business unit not found")
        row = self.db.execute("SELECT * FROM business_units WHERE id = ?", (unit_id,)).fetchone()
        if not row:
            raise ValueError("business unit not found")
        count = self.db.execute(
            "SELECT COUNT(*) FROM versions WHERE business_unit_id = ? AND project_id = ?",
            (unit_id, row["project_id"])
        ).fetchone()[0]
        return {
            "id": row["id"], "projectId": row["project_id"], "name": row["name"],
            "description": row["description"], "owner": row["owner"], "status": row["status"],
            "versionCount": int(count)
        }

    def create_business_unit(self, project_id: str, input: dict) -> dict:
        unit_id = f"unit_{uuid.uuid4().hex[:16]}"
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.db.execute(
            "INSERT INTO business_units (id, project_id, name, description, owner, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (unit_id, project_id, input.get("name", ""), input.get("description", ""),
             input.get("owner", ""), input.get("status", "进行中"), now)
        )
        self.db.commit()
        return self.update_business_unit(unit_id, {})

    def delete_business_unit(self, unit_id: str) -> None:
        row = self.db.execute("SELECT * FROM business_units WHERE id = ?", (unit_id,)).fetchone()
        if not row:
            raise ValueError("business unit not found")
        count = self.db.execute("SELECT COUNT(*) FROM versions WHERE business_unit_id = ?", (unit_id,)).fetchone()[0]
        if count > 0:
            raise ValueError("business unit still has versions")
        with self.db:
            self.db.execute("DELETE FROM code_repository_units WHERE business_unit_id = ?", (unit_id,))
            linked = self.db.execute(
                "SELECT id FROM code_repositories WHERE project_id = ? AND business_unit_id = ?",
                (row["project_id"], unit_id)
            ).fetchall()
            now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            for repository in linked:
                nxt = self.db.execute(
                    "SELECT business_unit_id FROM code_repository_units WHERE repository_id = ? ORDER BY rowid ASC LIMIT 1",
                    (repository["id"],)
                ).fetchone()
                self.db.execute(
                    "UPDATE code_repositories SET business_unit_id = ?, updated_at = ? WHERE id = ?",
                    (nxt["business_unit_id"] if nxt else None, now, repository["id"])
                )
            self.db.execute("DELETE FROM business_units WHERE id = ?", (unit_id,))

    def knowledge_status(self, project_id: str) -> dict:
        docs = self.db.execute("SELECT COUNT(*) FROM documents WHERE project_id = ? AND enabled = 1", (project_id,)).fetchone()[0]
        chunks = self.db.execute("SELECT COUNT(*) FROM knowledge_chunks WHERE project_id = ?", (project_id,)).fetchone()[0]
        row = self.db.execute("SELECT value FROM settings WHERE key = ?", (f"knowledge_indexed_at:{project_id}",)).fetchone()
        return {"documentCount": docs, "chunkCount": chunks, "indexedAt": row["value"] if row else ""}

    def reindex_knowledge(self, project_id: str) -> dict:
        docs = self.db.execute(
            "SELECT id, title, content FROM documents WHERE project_id = ? AND enabled = 1", (project_id,)
        ).fetchall()
        now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        chunks = []
        for doc in docs:
            for index, content in enumerate(chunk_document(f"{doc['title']}\n\n{doc['content'] or ''}")):
                chunks.append((f"chunk_{uuid.uuid4().hex[:16]}", project_id, doc["id"], index, content,
                               json.dumps(embed(content)), now, now))
        with self.db:
            self.db.execute("DELETE FROM knowledge_chunks WHERE project_id = ?", (project_id,))
            self.db.executemany(
                """INSERT INTO knowledge_chunks
                   (id, project_id, document_id, chunk_index, content, embedding_json, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""", chunks
            )
            self.db.execute(
                "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (f"knowledge_indexed_at:{project_id}", now)
            )
        self.sync_knowledge(project_id)
        return {"documentCount": len(docs), "chunkCount": len(chunks), "indexedAt": now}

    def search_knowledge(self, project_id: str, query: str, limit: int | None = None) -> list[dict]:
        config = memory_backend.get_persisted_config(self.db)
        configured_limit = memory_backend.resolve_top_k(config, "knowledge") if limit is None else int(limit or 4)
        effective_limit = max(1, min(configured_limit, 200))
        semantic = self._semantic_search_knowledge(project_id, query, effective_limit)
        if semantic is not None:
            return semantic
        self.sync_knowledge(project_id)
        results = self._rank(project_id, "knowledge", query, limit=max(effective_limit * 5, 20))
        min_score = float(config["retrieval"]["knowledge"].get("minScore") or 0.0)
        return [
            {"documentId": item["metadata"].get("documentId") or item["source_id"],
             "documentTitle": item["title"], "chunkIndex": item["metadata"].get("chunkIndex", 0),
             "content": item["content"], "score": item["score"]}
            for item in results if item["score"] >= max(0.02, min_score)
        ][:effective_limit]

    def retrieve_memory(self, project_id: str, session_id: str, version_id: str | None, query: str) -> dict:
        semantic = self._semantic_memory(project_id, session_id, version_id, query)
        if semantic is not None:
            return semantic
        self.sync_memory(project_id)
        def allowed(meta):
            layer = meta.get("layer")
            if layer == "project":
                return True
            if layer == "version":
                return bool(version_id and meta.get("versionId") == version_id)
            if layer == "session":
                return meta.get("sessionSourceId") == session_id
            return False
        config = memory_backend.get_persisted_config(self.db)
        caps = {layer: memory_backend.resolve_top_k(config, "memory", layer) for layer in ("project", "version", "session")}
        ranked = self._rank(project_id, "memory", query, where_meta=allowed, limit=200)
        groups: dict[str, list[dict]] = {"project": [], "version": [], "session": []}
        for item in ranked:
            layer = item["metadata"].get("layer")
            if layer not in groups:
                continue
            groups[layer].append({
                "id": item["source_id"], "title": item["title"], "content": item["content"],
                "kind": item["metadata"].get("kind") or "",
                "confidence": float(item["metadata"].get("confidence") or 1.0),
                "updatedAt": item["metadata"].get("updatedAt") or "", "score": item["score"]
            })
        result = {}
        for layer, items in groups.items():
            items.sort(key=lambda item: (item["score"], item["confidence"], item["updatedAt"]), reverse=True)
            result[layer] = items[:caps[layer]]
        return {"layers": result}

    def dispatch(self, method: str, params: dict):
        if method == "health":
            return self.health()
        if method == "search_knowledge":
            return {"hits": self.search_knowledge(params.get("projectId", ""), params.get("query", ""), params.get("limit"))}
        if method == "memory_backend_status":
            return {"status": self.memory_backend_status()}
        if method == "memory_backend_get":
            return {"config": self.memory_backend_get()}
        if method == "memory_backend_save":
            return {"config": self.memory_backend_save(params.get("config") or {}, params.get("secrets"))}
        if method == "knowledge_status":
            return self.knowledge_status(params.get("projectId", ""))
        if method == "reindex_knowledge":
            return self.reindex_knowledge(params.get("projectId", ""))
        if method == "projects_list":
            return {"projects": self.projects_list()}
        if method == "create_project":
            return {"project": self.create_project(params.get("input") or {})}
        if method == "delete_project":
            self.delete_project(params.get("projectId", ""))
            return {"ok": True}
        if method == "global_search":
            return {"hits": self.global_search(params.get("query", ""))}
        if method == "projects_update":
            return {"project": self.update_project(params.get("projectId", ""), params.get("input") or {})}
        if method == "projects_set_current":
            return {"project": self.set_current_project(params.get("projectId", ""))}
        if method == "versions_list":
            return {"versions": self.versions_list(params.get("projectId", ""))}
        if method == "create_version":
            return {"version": self.create_version(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_version":
            return {"version": self.update_version(params.get("versionId", ""), params.get("input") or {})}
        if method == "set_current_version":
            return {"versions": self.set_current_version(params.get("projectId", ""), params.get("versionId", ""))}
        if method == "delete_version":
            self.delete_version(params.get("versionId", ""))
            return {"ok": True}
        if method == "requirements_list":
            return {"requirements": self.requirements_list(params.get("projectId", ""))}
        if method == "documents_list":
            return {"documents": self.documents_list(params.get("projectId", ""))}
        if method == "business_units_list":
            return {"businessUnits": self.business_units_list(params.get("projectId", ""))}
        if method == "document_folders_list":
            return {"documentFolders": self.document_folders_list(params.get("projectId", ""))}
        if method == "add_requirement_point":
            return {"ok": True, **self.add_requirement_point(
                params.get("requirementId", ""), params.get("title", ""), params.get("detail", "")
            )}
        if method == "update_requirement_point":
            return {"ok": True, **self.update_requirement_point(params.get("pointId", ""), params.get("input") or {})}
        if method == "delete_requirement_point":
            return {"ok": True, **self.delete_requirement_point(params.get("pointId", ""))}
        if method == "create_document_folder":
            return {"folder": self.create_document_folder(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_document_folder":
            return {"folder": self.update_document_folder(params.get("folderId", ""), params.get("input") or {})}
        if method == "delete_document_folder":
            self.delete_document_folder(params.get("folderId", ""))
            return {"ok": True}
        if method == "move_document_folder":
            return {"documentFolders": self.move_document_folder(
                params.get("folderId", ""), params.get("parentId"), params.get("targetIndex")
            )}
        if method == "control_sessions_list":
            return {"sessions": self.control_sessions_list(params.get("projectId", ""))}
        if method == "control_messages_list":
            return {"messages": self.control_messages_list(params.get("sessionId", ""))}
        if method == "control_add_message":
            return {"message": self.add_control_message(
                params.get("sessionId", ""), params.get("role", "assistant"), params.get("text", ""),
                params.get("mode", "execute"), params.get("citations"), params.get("requirementId"),
                params.get("versionId")
            )}
        if method == "control_update_session_title":
            self.update_control_session_title(params.get("sessionId", ""), params.get("title", ""))
            return {"ok": True}
        if method == "requirement_qa_messages":
            return {"messages": self.requirement_qa_messages(
                params.get("projectId", ""), params.get("requirementId", "")
            )}
        if method == "requirement_qa_records":
            return {"records": self.requirement_qa_records(
                params.get("projectId", ""), params.get("requirementId", "")
            )}
        if method == "control_create_session":
            return {"session": self.create_control_session(params.get("projectId", ""), params.get("mode", "execute"))}
        if method == "control_set_mode":
            return {"session": self.set_control_session_mode(params.get("sessionId", ""), params.get("mode", ""))}
        if method == "control_session_stats":
            return {"stats": self.control_session_stats(params.get("sessionId", ""))}
        if method == "control_model_requests":
            return {"requests": self.control_model_requests(params.get("sessionId", ""), params.get("limit", 100))}
        if method == "usage_stats":
            return {"stats": self.usage_stats(params.get("projectId"))}
        if method == "set_prototype_annotations":
            self.set_prototype_annotations(params.get("projectId", ""), bool(params.get("enabled")))
            return {"ok": True}
        if method == "flow_cards_list":
            return {"flowCards": self.flow_cards_list(params.get("projectId", ""))}
        if method == "skills_list":
            return {"skills": self.skills_list(params.get("projectId", ""))}
        if method == "workflows_list":
            return {"workflows": self.workflows_list(params.get("projectId", ""))}
        if method == "create_skill":
            return {"skill": self.create_skill(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_skill":
            return {"skill": self.update_skill(params.get("skillId", ""), params.get("input") or {})}
        if method == "delete_skill":
            self.delete_skill(params.get("skillId", ""))
            return {"ok": True}
        if method == "capability_versions_list":
            return {"versions": self.capability_versions_list(
                params.get("projectId", ""), params.get("entityType", ""), params.get("entityId", "")
            )}
        if method == "create_workflow":
            return {"workflow": self.create_workflow(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_workflow":
            return {"workflow": self.update_workflow(params.get("workflowId", ""), params.get("input") or {})}
        if method == "delete_workflow":
            self.delete_workflow(params.get("workflowId", ""))
            return {"ok": True}
        if method == "run_workflow":
            try:
                return {"result": self.run_workflow(
                    params.get("projectId", ""), params.get("workflowId", ""), params.get("input", ""),
                    params.get("config") or {}, params.get("apiKey"),
                )}
            except Exception as error:
                # A handled workflow error must not trigger a second full run in TS.
                return {"handled": True, "error": str(error)}
        if method == "workflow_runs_list":
            return {"runs": self.list_workflow_runs(
                params.get("projectId", ""), params.get("workflowId") or None
            )}
        if method == "capability_template_export":
            return {"payload": self.capability_template_export(
                params.get("projectId", ""), params.get("entityType", ""), params.get("entityId", "")
            )}
        if method == "capability_template_import":
            return {"result": self.capability_template_import(
                params.get("projectId", ""), params.get("entityType", ""), params.get("data") or {}
            )}
        if method == "upload_skill":
            return {"skill": self.upload_skill(
                params.get("projectId", ""), params.get("fileName", ""), params.get("raw", "")
            )}
        if method == "workflow_scheduler_tick":
            return self.workflow_scheduler_tick(params.get("config") or {}, params.get("apiKey"))
        if method == "restore_capability_version":
            return {"result": self.restore_capability_version(params.get("revisionId", ""))}
        if method == "create_environment":
            return {"environment": self.create_environment(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_environment":
            return {"environment": self.update_environment(params.get("envId", ""), params.get("input") or {})}
        if method == "delete_environment":
            self.delete_environment(params.get("envId", ""))
            return {"ok": True}
        if method == "version_split_candidates":
            return {"candidates": self.version_split_candidates(
                params.get("projectId", ""), params.get("sourceVersionId", "")
            )}
        if method == "version_splits_list":
            return {"splits": self.version_splits_list(params.get("projectId", ""), params.get("limit", 10))}
        if method == "environments_list":
            return {"environments": self.environments_list(params.get("projectId", ""))}
        if method == "sandbox_items_list":
            return {"sandboxItems": self.sandbox_items_list(params.get("projectId", ""))}
        if method == "mcp_servers_list":
            return {"mcpServers": self.mcp_servers_list(params.get("projectId", ""))}
        if method == "mcp_statuses":
            manager = getattr(self, "_python_mcp_manager", None)
            if manager is None:
                manager = self._python_mcp_manager = mcp_client.McpManager()
            return {"statuses": manager.list_statuses(self.mcp_servers_list(params.get("projectId", "")))}
        if method == "mcp_connect":
            server = next((item for item in self.mcp_servers_list(params.get("projectId", "")) if item["id"] == params.get("serverId", "")), None)
            if not server:
                raise ValueError("MCP 配置不存在")
            manager = getattr(self, "_python_mcp_manager", None)
            if manager is None:
                manager = self._python_mcp_manager = mcp_client.McpManager()
            return {"status": manager.connect(server)}
        if method == "mcp_disconnect":
            manager = getattr(self, "_python_mcp_manager", None)
            if manager is None:
                manager = self._python_mcp_manager = mcp_client.McpManager()
            manager.disconnect(params.get("serverId", ""))
            return {"statuses": manager.list_statuses(self.mcp_servers_list(params.get("projectId", "")))}
        if method == "mcp_connected_tools":
            manager = getattr(self, "_python_mcp_manager", None)
            return {"tools": manager.list_connected_tools() if manager is not None else []}
        if method == "mcp_call_tool":
            manager = getattr(self, "_python_mcp_manager", None)
            if manager is None:
                return {"ok": False, "error": "MCP 服务本轮不可用（未连接或已停用），下一条消息可重试", "errorCode": "MCP_SERVER_UNAVAILABLE", "retryScope": "next_turn"}
            try:
                return {"ok": True, "result": manager.call_tool(params.get("serverId", ""), params.get("toolName", ""), params.get("args") or {})}
            except mcp_client.McpToolError as error:
                return {"ok": False, "error": str(error), "errorCode": error.code, **({"retryScope": error.retryScope} if getattr(error, "retryScope", None) else {})}
            except Exception as error:
                return {"ok": False, "error": str(error) or "MCP 工具调用失败", "errorCode": "MCP_TOOL_CALL_FAILED"}
        if method == "create_mcp_server":
            return {"server": self.create_mcp_server(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_mcp_server":
            return {"server": self.update_mcp_server(params.get("serverId", ""), params.get("input") or {})}
        if method == "delete_mcp_server":
            self.delete_mcp_server(params.get("serverId", ""))
            return {"ok": True}
        if method == "vault_entries_list":
            return {"vaultEntries": self.vault_entries_list(params.get("projectId", ""))}
        if method == "vault_create_entry":
            return {"entry": self.create_vault_entry(params.get("projectId", ""), params.get("input") or {})}
        if method == "vault_update_entry":
            return {"entry": self.update_vault_entry(params.get("entryId", ""), params.get("input") or {})}
        if method == "vault_get_encrypted":
            row = self.db.execute("SELECT password_encrypted FROM vault_entries WHERE id = ?", (params.get("entryId", ""),)).fetchone()
            if not row:
                raise ValueError("密码条目不存在")
            return {"encrypted": row["password_encrypted"]}
        if method == "vault_record_audit":
            self.record_vault_audit(params.get("projectId", ""), params.get("entryId", ""), params.get("action", ""), params.get("detail", ""))
            self.db.commit()
            return {"ok": True}
        if method == "vault_export":
            return {"json": self.export_vault(params.get("projectId", ""))}
        if method == "vault_import":
            return {"result": self.import_vault(params.get("serialized", ""))}
        if method == "document_export_markdown":
            return {"markdown": self.document_export_markdown(params.get("projectId", ""), params.get("documentId", ""))}
        if method == "documents_export_all_markdown":
            return {"result": self.documents_export_all_markdown(params.get("projectId", ""))}
        if method == "vault_fill_candidates":
            return {"credentials": self.vault_fill_candidates(params.get("projectId", ""), params.get("targetUrl", ""))}
        if method == "vault_fill_start":
            server = getattr(self, "_python_vault_fill", None)
            db_path = params.get("dbPath") or str(pathlib.Path(self._workspace_path) / ".workbench" / "workbench.db")
            if server is None or getattr(server, "_db_path_for_compare", db_path) != db_path:
                if server is not None:
                    server.stop()
                server = vault_fill_server.VaultFillServer(db_path, self._vault_host_decrypt, params.get("extensionPath", ""))
                server._db_path_for_compare = db_path
                self._python_vault_fill = server
            return {"status": server.start()}
        if method == "vault_fill_status":
            server = getattr(self, "_python_vault_fill", None)
            if server is not None:
                return {"status": server.status()}
            return {"status": {"running": False, "port": 0, "token": "", "url": "", "extensionPath": params.get("extensionPath", "")}}
        if method == "vault_fill_stop":
            server = getattr(self, "_python_vault_fill", None)
            if server is not None:
                return {"status": server.stop()}
            return {"status": {"running": False, "port": 0, "token": "", "url": "", "extensionPath": params.get("extensionPath", "")}}
        if method == "delete_vault_entry":
            self.delete_vault_entry(params.get("entryId", ""))
            return {"ok": True}
        if method == "board_columns_list":
            return {"boardColumns": self.board_columns_list(params.get("projectId", ""))}
        if method == "create_board_card":
            return {"boardColumns": self.create_board_card(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_board_card":
            return {"boardColumns": self.update_board_card(params.get("cardId", ""), params.get("input") or {})}
        if method == "delete_board_card":
            return {"boardColumns": self.delete_board_card(params.get("cardId", ""))}
        if method == "move_board_card":
            return {"boardColumns": self.move_board_card(
                params.get("cardId", ""), params.get("targetColumnId", ""), params.get("targetIndex")
            )}
        if method == "delivery_templates_list":
            return {"library": delivery_templates.list_delivery_template_library(self.db, params.get("projectId", ""))}
        if method == "delivery_template_import":
            template = delivery_templates.import_delivery_template(
                self.db, self._workspace_path, params.get("projectId", ""), params.get("input") or {}
            )
            return {"template": template, "library": delivery_templates.list_delivery_template_library(self.db, params.get("projectId", ""))}
        if method == "delivery_template_activate":
            delivery_templates.activate_delivery_template(self.db, params.get("projectId", ""), params.get("templateId", ""))
            return {"library": delivery_templates.list_delivery_template_library(self.db, params.get("projectId", ""))}
        if method == "delivery_template_propose":
            template = delivery_templates.propose_delivery_template_optimization(self.db, params.get("projectId", ""), params.get("templateId", ""))
            return {"template": template, "library": delivery_templates.list_delivery_template_library(self.db, params.get("projectId", ""))}
        if method == "delivery_template_accept":
            delivery_templates.accept_delivery_template_optimization(self.db, params.get("projectId", ""), params.get("templateId", ""))
            return {"library": delivery_templates.list_delivery_template_library(self.db, params.get("projectId", ""))}
        if method == "delivery_template_dismiss":
            template = delivery_templates.dismiss_delivery_template_optimization(self.db, params.get("projectId", ""), params.get("templateId", ""))
            return {"template": template, "library": delivery_templates.list_delivery_template_library(self.db, params.get("projectId", ""))}
        if method == "delivery_overview":
            return {"overview": self.delivery_overview(
                params.get("projectId", ""), params.get("versionId") or None,
                params.get("config") or {}, bool(params.get("configured")),
            )}
        if method == "delivery_generate":
            try:
                return {"result": self.delivery_generate(
                    params.get("projectId", ""), params.get("versionId") or None, params.get("kind", "brp"),
                    params.get("config") or {}, params.get("apiKey"), bool(params.get("configured")),
                )}
            except Exception as error:
                return {"handled": True, "error": str(error)}
        if method == "delivery_confirm":
            try:
                return {"overview": self.delivery_confirm(
                    params.get("projectId", ""), params.get("versionId") or None, params.get("kind", ""),
                    params.get("acceptedWarningIds") or [], params.get("config") or {}, bool(params.get("configured")),
                )}
            except Exception as error:
                return {"handled": True, "error": str(error)}
        if method == "delivery_review":
            try:
                return {"overview": self.delivery_review(
                    params.get("projectId", ""), params.get("versionId") or None, params.get("kind", ""),
                    params.get("config") or {}, params.get("apiKey"), bool(params.get("configured")),
                )}
            except Exception as error:
                return {"handled": True, "error": str(error)}
        if method == "delivery_export_prepare":
            doc = document_export.build_export_content(
                self.db, params.get("projectId", ""), params.get("versionId", ""), params.get("kind", "brp"),
                screenshots=None, status_override=params.get("statusOverride"), workspace_path=params.get("workspacePath"),
            )
            return {"document": doc.to_dict()}
        if method == "mcp_audit_page":
            return {"page": self.mcp_audit_page(
                params.get("projectId", ""), params.get("page", 1), params.get("pageSize", 10)
            )}
        if method == "vault_audit_page":
            return {"page": self.vault_audit_page(
                params.get("projectId", ""), params.get("page", 1), params.get("pageSize", 10)
            )}
        if method == "set_requirement_document":
            self.set_requirement_document(params.get("requirementId", ""), params.get("documentId", ""), bool(params.get("linked")))
            return {"ok": True}
        if method == "delete_requirement":
            self.delete_requirement(params.get("requirementId", ""))
            return {"ok": True}
        if method == "delete_document":
            self.delete_document(params.get("documentId", ""))
            return {"ok": True}
        if method == "update_document":
            return {"document": self.update_document(params.get("documentId", ""), params.get("input") or {})}
        if method == "create_document":
            return {"document": self.create_document(params.get("projectId", ""), params.get("input") or {})}
        if method == "document_versions_list":
            return {"versions": self.document_versions_list(params.get("documentId", ""))}
        if method == "restore_document_version":
            return {"document": self.restore_document_version(params.get("revisionId", ""))}
        if method == "save_requirement_plan":
            self.save_requirement_plan(params.get("requirementId", ""), params.get("input") or {})
            return {"ok": True}
        if method == "update_requirement":
            self.update_requirement(params.get("requirementId", ""), params.get("input") or {})
            return {"ok": True}
        if method == "confirm_requirement_design":
            self.confirm_requirement_design(params.get("requirementId", ""))
            return {"ok": True}
        if method == "save_requirement_design":
            self.save_requirement_design(params.get("requirementId", ""), params.get("input") or {})
            return {"ok": True}
        if method == "append_requirement_history":
            self.append_requirement_history(
                params.get("requirementId", ""), params.get("kind", ""), params.get("content", "")
            )
            return {"ok": True}
        if method == "save_requirement_prototype":
            self.save_requirement_prototype(params.get("requirementId", ""), params.get("input") or {})
            return {"ok": True}
        if method == "create_requirement":
            return {"ok": True, **self.create_requirement(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_business_unit":
            return {"unit": self.update_business_unit(params.get("unitId", ""), params.get("input") or {})}
        if method == "create_business_unit":
            return {"unit": self.create_business_unit(params.get("projectId", ""), params.get("input") or {})}
        if method == "delete_business_unit":
            self.delete_business_unit(params.get("unitId", ""))
            return {"ok": True}
        if method == "retrieve_memory":
            return self.retrieve_memory(
                params.get("projectId", ""), params.get("sessionId", ""),
                params.get("versionId"), params.get("query", "")
            )
        if method == "memory_settings_get":
            return {"settings": self.get_memory_settings()}
        if method == "memory_settings_save":
            return {"settings": self.save_memory_settings(params.get("input") or {})}
        if method == "memory_items_list":
            return {"items": self.list_memory_items(
                params.get("projectId", ""), params.get("layer"), params.get("versionId")
            )}
        if method == "refresh_session_memory":
            return {"memory": self.refresh_session_memory(
                params.get("projectId", ""), params.get("sessionId", ""),
                {"versionId": params.get("versionId"), "businessUnitId": params.get("businessUnitId")},
            )}
        if method == "refresh_project_memory":
            return {"items": self.refresh_project_memory(params.get("projectId", ""))}
        if method == "refresh_version_memory":
            return {"items": self.refresh_version_memory(
                params.get("projectId", ""), params.get("versionId", "")
            )}
        if method == "evolve_project_knowledge":
            return {"run": self.evolve_project_knowledge(params.get("projectId", ""), {
                "trigger": params.get("trigger") or "manual", "force": bool(params.get("force")),
            })}
        if method == "memory_evolution_runs":
            return {"runs": self.list_memory_evolution_runs(
                params.get("projectId", ""), params.get("limit", 12)
            )}
        if method == "memory_overview":
            project_id = params.get("projectId", "")
            version_id = params.get("versionId")
            project_items = self.refresh_project_memory(project_id)
            version_items = self.refresh_version_memory(project_id, version_id) if version_id else []
            return {"overview": {
                "settings": self.get_memory_settings(),
                "projectItems": project_items,
                "versionItems": version_items,
                "sessionItems": self.list_memory_items(project_id, layer="session"),
                "repositories": self.code_repositories_list(project_id),
                "risks": self.list_risk_items(project_id, version_id),
                "evolutionRuns": self.list_memory_evolution_runs(project_id, 8),
            }}
        if method == "memory_generate_risks":
            return {"risks": self.generate_version_risks(
                params.get("projectId", ""), params.get("versionId", "")
            )}
        if method == "risk_items_list":
            return {"risks": self.list_risk_items(params.get("projectId", ""), params.get("versionId") or None)}
        if method == "requirement_detail":
            return {"detail": self.get_requirement_detail(params.get("requirementId", ""))}
        if method == "requirements_ai_batch":
            return {"result": self.ai_batch_requirements(
                params.get("projectId", ""), params.get("input") or {},
                params.get("config") or {}, params.get("apiKey"),
            )}
        if method == "requirements_analyze_design":
            return {"result": self.analyze_requirement_design(
                params.get("requirementId", ""), params.get("config") or {}, params.get("apiKey")
            )}
        if method == "requirement_generate_prototype":
            return {"detail": self.generate_requirement_prototype(params.get("requirementId", ""), params.get("options") or None)}
        if method == "prototype_summaries_list":
            return {"summaries": self.list_prototype_summaries(
                params.get("projectId") or None, params.get("versionLabel") or None
            )}
        if method == "prototype_generate_version":
            return {"prototype": self.generate_version_prototype(
                params.get("projectId", ""), params.get("versionId", "")
            )}
        if method == "prototype_get_version":
            return {"prototype": self.get_version_prototype(params.get("versionId", ""))}
        if method == "prd_screenshot_plan":
            return {"plan": self.prd_screenshot_plan(params.get("projectId", ""), params.get("versionId", ""))}
        if method == "prd_screenshot_finalize":
            return {"screenshots": self.prd_screenshot_finalize(
                params.get("projectId", ""), params.get("versionId", ""), params.get("workspacePath", ""),
                params.get("captured") or [],
            )}
        if method == "prd_get":
            return {"prd": self.get_prd(params.get("projectId", ""), params.get("versionId", ""))}
        if method == "prd_generate":
            return {"prd": self.generate_prd(
                params.get("projectId", ""), params.get("versionId", ""), params.get("template") or "standard"
            )}
        if method == "prd_save":
            return {"prd": self.save_prd(
                params.get("projectId", ""), params.get("versionId", ""), params.get("input") or {}
            )}
        if method == "prd_revisions":
            return {"revisions": self.list_prd_revisions(params.get("projectId", ""), params.get("versionId", ""))}
        if method == "prd_restore_revision":
            return {"prd": self.restore_prd_revision(params.get("revisionId", ""))}
        if method == "prd_save_screenshots":
            return {"prd": self.save_prd_screenshots(
                params.get("projectId", ""), params.get("versionId", ""), params.get("screenshots") or []
            )}
        if method == "brp_get":
            return {"document": self._get_brp(params.get("projectId", ""), params.get("versionId", ""))}
        if method == "brp_generate":
            return {"document": self.generate_brp(params.get("projectId", ""), params.get("versionId") or None)}
        if method == "brp_save":
            return {"document": self.save_brp(
                params.get("projectId", ""), params.get("versionId") or None, params.get("input") or {}
            )}
        if method == "manual_get":
            return {"document": self._get_operation_manual(params.get("projectId", ""), params.get("versionId", ""))}
        if method == "manual_generate":
            return {"document": self.generate_operation_manual(params.get("projectId", ""), params.get("versionId") or None)}
        if method == "manual_save":
            return {"document": self.save_operation_manual(
                params.get("projectId", ""), params.get("versionId") or None, params.get("input") or {}
            )}
        if method == "version_split_points":
            return {"result": self.split_version_points(
                params.get("projectId", ""), params.get("input") or {}
            )}
        if method == "scan_code_repository":
            return {"summary": code_index.scan_code_repository(params.get("path", ""))}
        if method == "export_project":
            return {"json": self.export_project(params.get("projectId", ""))}
        if method == "import_project":
            return {"project": self.import_project(params.get("serialized", ""))}
        if method == "sync_code_repository":
            return {"result": code_index.sync_code_repository(
                params.get("repository") or {}, params.get("cachePath") or None
            )}
        if method == "list_repository_branches":
            return {"branches": code_index.list_repository_branches(
                params.get("sourceType", "local"), params.get("source", "")
            )}
        if method == "code_repositories_list":
            return {"repositories": self.code_repositories_list(params.get("projectId", ""))}
        if method == "create_code_repository":
            return {"repository": self.create_code_repository(params.get("projectId", ""), params.get("input") or {})}
        if method == "update_code_repository":
            return {"repository": self.update_code_repository(params.get("repositoryId", ""), params.get("input") or {})}
        if method == "delete_code_repository":
            self.remove_code_repository(params.get("repositoryId", ""))
            return {"ok": True}
        if method == "save_code_repository_index":
            return {"repository": self.save_code_repository_index(
                params.get("repositoryId", ""), params.get("index") or {}
            )}
        if method == "repository_update_preview":
            return {"preview": self.repository_update_preview(params.get("repositoryId", ""))}
        if method == "repository_apply_update":
            return {"result": self.repository_apply_update(params.get("repositoryId", ""))}
        if method == "repository_discard_update":
            return {"ok": self.repository_discard_update(params.get("repositoryId", ""))}
        if method == "code_understanding_refresh":
            return {"document": self.refresh_code_understanding_document(params.get("projectId", ""))}
        if method == "code_load_start":
            return {"job": self.code_load_start(params.get("projectId", ""), params.get("repositoryIds") or None)}
        if method == "code_load_status":
            return {"job": self.code_load_status()}
        if method == "agent_event_probe":
            return self.agent_event_probe(params.get("event", "agent:probe"), params.get("payload"))
        if method == "agent_tool_execute":
            return self.agent_tool_execute(params.get("name", ""), params.get("args") or {}, params.get("context") or {})
        if method == "agent_run_loop":
            return self.agent_run_loop(params)
        if method == "agent_run_context":
            return self.agent_run_context(params)
        if method == "agent_resume_context":
            return self.agent_resume_context(params)
        raise ValueError(f"unknown method: {method}")


AGENT_CANCEL_EVENTS = {}


def main() -> None:
    # Frozen Windows executables can default a redirected stdout/stdin to the
    # OEM code page (GBK here). The JSON Lines protocol is always UTF-8 and
    # project content may contain characters such as arrows outside GBK.
    for stream, errors in ((sys.stdin, "replace"), (sys.stdout, "backslashreplace"), (sys.stderr, "backslashreplace")):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors=errors)
            except (ValueError, OSError):
                pass
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", required=True)
    args = parser.parse_args()
    store = Store(args.db)
    write_lock = threading.Lock()

    def write_line(obj) -> None:
        with write_lock:
            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
            sys.stdout.flush()

    def emit_event(event: str, payload=None) -> None:
        write_line({"event": event, "payload": payload or {}})

    store.on_event = emit_event

    def run_agent_request(request: dict) -> None:
        request_id = request.get("id")
        params = request.get("params") or {}
        session_key = str(params.get("sessionId") or "")
        cancel_event = threading.Event()
        if session_key:
            AGENT_CANCEL_EVENTS[session_key] = cancel_event
        worker_store = None
        try:
            worker_store = Store(args.db)
            worker_store.on_event = emit_event
            worker_store.cancel_event = cancel_event
            result = worker_store.dispatch(str(request.get("method", "")), params)
            response = {"id": request_id, "ok": True, "result": result}
        except Exception as exc:
            response = {"id": request_id, "ok": False, "error": str(exc)}
        finally:
            if session_key and AGENT_CANCEL_EVENTS.get(session_key) is cancel_event:
                AGENT_CANCEL_EVENTS.pop(session_key, None)
            if worker_store is not None:
                try:
                    worker_store.db.close()
                except Exception:
                    pass
        write_line(response)

    def run_host_bridge_request(request: dict) -> None:
        """Run retrieval off the stdin loop so safeStorage RPC replies can be read."""
        worker_store = None
        try:
            worker_store = Store(args.db)
            worker_store.on_event = emit_event
            result = worker_store.dispatch(str(request.get("method", "")), request.get("params") or {})
            response = {"id": request.get("id"), "ok": True, "result": result}
        except Exception as exc:
            response = {"id": request.get("id"), "ok": False, "error": str(exc)}
        finally:
            if worker_store is not None:
                try:
                    worker_store._reset_semantic_backend()
                    worker_store.db.close()
                except Exception:
                    pass
        write_line(response)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            method = str(request.get("method", ""))
            params = request.get("params") or {}
            if method == "__host_response":
                resolve_host_response(params)
                continue
            if method in ("agent_run_context", "agent_run_loop", "agent_resume_context"):
                threading.Thread(target=run_agent_request, args=(request,), daemon=True).start()
                continue
            if method in ("memory_backend_status", "search_knowledge", "retrieve_memory", "reindex_knowledge"):
                threading.Thread(target=run_host_bridge_request, args=(request,), daemon=True).start()
                continue
            if method == "agent_cancel":
                cancel_event = AGENT_CANCEL_EVENTS.get(str(params.get("sessionId") or ""))
                if cancel_event is not None:
                    cancel_event.set()
                result = {"cancelled": cancel_event is not None}
            else:
                result = store.dispatch(method, params)
            response = {"id": request_id, "ok": True, "result": result}
        except Exception as exc:  # keep the sidecar alive; return structured error
            response = {"id": request_id, "ok": False, "error": str(exc)}
        write_line(response)


if __name__ == "__main__":
    main()
