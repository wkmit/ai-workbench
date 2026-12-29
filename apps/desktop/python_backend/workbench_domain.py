"""Python-owned workbench domain operations for the remaining Agent tools.

This mixin ports the deterministic domain work behind get_context, existing
functionality, project/document creation, BRP/PRD, prototype generation and
cross-version risk checks. Store in sidecar.py inherits from it.
"""
import datetime
import gzip
import hashlib
import json
import math
import os
import pathlib
import re
import sqlite3
import time
import uuid

import ai_client
import delivery_spec
from delivery_default_template import is_default_delivery_template
import project_intelligence as intelligence
import prototype_annotations
import prototype_generator
from project_intelligence import iso_now

_SELF_EVOLUTION_BLOCK_RE = re.compile(
    r"<!-- SELF_EVOLUTION_ADDENDUM_START -->[\s\S]*?<!-- SELF_EVOLUTION_ADDENDUM_END -->"
)
_SELF_EVOLUTION_STRIP_RE = re.compile(
    r"\n*<!-- SELF_EVOLUTION_ADDENDUM_START -->[\s\S]*?<!-- SELF_EVOLUTION_ADDENDUM_END -->\n*"
)

_VAULT_ENTRY_TYPES = (
    "website", "mysql", "postgresql", "sqlserver", "oracle", "mongodb", "redis", "ssh", "other",
)


def _normalize_vault_entry_type(value, *, strict=False):
    text = str(value or "").strip().lower()
    if not text:
        return "website"
    if text in _VAULT_ENTRY_TYPES:
        return text
    if strict:
        raise ValueError("不支持的凭据类型")
    return "website"


def _js_id(prefix):
    return f"{prefix}-{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}"


def _json_compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _parse_list(value):
    try:
        parsed = json.loads(value or "[]")
        return parsed if isinstance(parsed, list) else []
    except Exception:
        return []


def _parse_dict(value, fallback=None):
    try:
        parsed = json.loads(value or "{}")
        return parsed if isinstance(parsed, dict) else (fallback if fallback is not None else {})
    except Exception:
        return fallback if fallback is not None else {}


def _normalize_release_status(status, release_status):
    release = str(release_status or "").strip()
    if release and release != "未上线":
        return release
    if status in ("已上线", "开发中", "未上线"):
        return status
    if status == "已归档":
        return "已上线"
    return release or "未上线"


def _format_zh_datetime(value):
    try:
        parsed = datetime.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        parsed = parsed.astimezone()
        return (
            f"{parsed.year}/{parsed.month:02d}/{parsed.day:02d} "
            f"{parsed.hour:02d}:{parsed.minute:02d}:{parsed.second:02d}"
        )
    except Exception:
        return str(value or "")


def _embed_text(text):
    """Exact TS knowledge.embedText hash-vector (signed FNV-1a bucket)."""
    vector = [0.0] * 384
    normalized = re.sub(r"\s+", " ", str(text or "").lower())
    tokens = set(re.findall(r"[a-z0-9_]+", normalized))
    for run in re.findall(r"[\u4e00-\u9fff]+", normalized):
        for index, char in enumerate(run):
            tokens.add(char)
            if index + 1 < len(run):
                tokens.add(run[index:index + 2])
            if index + 2 < len(run):
                tokens.add(run[index:index + 3])
    for token in tokens:
        h = 0x811C9DC5
        for char in token:
            h ^= ord(char)
            h = (h * 0x01000193) & 0xFFFFFFFF
        signed = h if h < 0x80000000 else h - 0x100000000
        vector[abs(signed) % 384] += 1.0 if (signed & 1) == 0 else -1.0
    norm = math.sqrt(sum(value * value for value in vector))
    return [round(value / norm, 6) for value in vector] if norm else vector


def _cosine(left, right):
    length = min(len(left), len(right))
    dot = sum(left[index] * right[index] for index in range(length))
    norm_left = math.sqrt(sum(left[index] * left[index] for index in range(length)))
    norm_right = math.sqrt(sum(right[index] * right[index] for index in range(length)))
    return dot / (norm_left * norm_right) if norm_left and norm_right else 0.0


def _build_risk_text(detail):
    return "\n".join(filter(None, [
        detail.get("title") or "",
        detail.get("summary") or "",
        " ".join(f"{point.get('title', '')} {point.get('detail', '')}" for point in detail.get("points") or []),
        detail.get("designLogic") or "",
        detail.get("designNote") or "",
        " ".join(detail.get("designFlows") or []),
        " ".join(f"{impact.get('dimension', '')} {impact.get('detail', '')}" for impact in detail.get("designImpacts") or []),
    ]))


def _risk_terms(detail):
    text = "\n".join([
        detail.get("title") or "", detail.get("summary") or "",
        *[point.get("title") or "" for point in detail.get("points") or []],
        *[re.split(r"[：:]", flow, 1)[0] for flow in detail.get("designFlows") or []],
        *[impact.get("dimension") or "" for impact in detail.get("designImpacts") or []],
    ])
    tokens = {}
    for segment in re.split(r"[\s，,。；;：:、/→|（）()\[\]【】\-_]+", text):
        clean = segment.strip()
        if 2 <= len(clean) <= 16:
            tokens[clean] = True
    for match in re.finditer(r"[a-zA-Z][a-zA-Z0-9_\-/]{2,}", text):
        tokens[match.group(0).lower()] = True
    return tokens


def _shared_risk_keywords(left, right):
    shared = [token for token in left if token in right]
    shared.sort(key=len, reverse=True)
    result = []
    for token in shared:
        if any(token in item for item in result):
            continue
        result.append(token)
        if len(result) >= 8:
            break
    return result


def parse_skill_upload(file_name, raw):
    text = str(raw or "").lstrip("\ufeff")
    if not text.strip():
        raise ValueError("技能文件为空")
    fallback_name = re.sub(r"\.(?:md|markdown|txt|json)$", "", re.split(r"[\\/]", str(file_name or ""))[-1], flags=re.I).strip() or "上传技能"
    if text.lstrip().startswith("{"):
        try:
            data = json.loads(text)
            if not isinstance(data, dict):
                raise ValueError("not-object")
        except Exception:
            raise ValueError("技能文件不是有效的 JSON")
        if data.get("entityType") is not None and data.get("entityType") != "skill":
            raise ValueError("不是技能文件：entityType 必须为 skill")
        if data.get("schemaVersion") is not None and int(data.get("schemaVersion")) != 1:
            raise ValueError("不支持的技能文件版本")
        name = str(data.get("name") or fallback_name).strip()[:160]
        instructions = str(data.get("instructions") or data.get("instruction") or data.get("content") or "").strip()
        if not name:
            raise ValueError("技能名称不能为空")
        if not instructions:
            raise ValueError("技能文件缺少 instructions 指令内容")
        return {"name": name, "description": str(data.get("description") or data.get("desc") or "").strip()[:500], "instructions": instructions, "enabled": data.get("enabled") is not False}
    match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---\r?\n?", text)
    meta, body = {}, text
    if match:
        body = text[match.end():]
        for line in re.split(r"\r?\n", match.group(1)):
            entry = re.match(r"^\s*([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)\s*$", line)
            if entry:
                value = entry.group(2).strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                    value = value[1:-1].strip()
                meta[entry.group(1).lower()] = value
    instructions = body.strip()
    if not instructions:
        raise ValueError("技能文件缺少指令内容")
    heading = re.search(r"^#\s+(.+)$", instructions, flags=re.M)
    name = (meta.get("name") or (heading.group(1).strip() if heading else "") or fallback_name).strip()[:160]
    if not name:
        raise ValueError("技能名称不能为空")
    first_paragraph = next((line.strip() for line in instructions.splitlines() if line.strip() and not line.strip().startswith("#")), "")
    enabled = True if meta.get("enabled") is None else meta["enabled"].lower() != "false"
    return {"name": name, "description": (meta.get("description") or first_paragraph).strip()[:500], "instructions": instructions, "enabled": enabled}


class WorkbenchDomainMixin:
    # ---- settings / ids / shared document context -------------------------

    def _setting(self, key):
        row = self.db.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else None

    def _set_setting(self, key, value):
        self.db.execute(
            "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )

    def _column_exists(self, table, column):
        try:
            rows = self.db.execute(f"PRAGMA table_info({table})").fetchall()
        except Exception:
            return False
        return any(row["name"] == column for row in rows)

    def spill_tool_output(self, content):
        data = content.encode("utf-8")
        output_id = hashlib.sha256(data).hexdigest()[:24]
        directory = pathlib.Path(self._workspace_path) / ".workbench" / "cache" / "tool-outputs"
        directory.mkdir(parents=True, exist_ok=True)
        output_path = directory / f"{output_id}.txt"
        if not output_path.exists():
            output_path.write_bytes(data)
        return {"id": output_id, "path": str(output_path), "chars": len(content)}

    def archive_transcript(self, session_id, input):
        """Gzip + content-address the pre-compaction model-visible transcript."""
        if not self._column_exists("control_sessions", "id"):
            return None
        session = self.db.execute(
            "SELECT id, project_id FROM control_sessions WHERE id = ?", (session_id,)
        ).fetchone()
        if not session:
            return None
        raw = json.dumps(input.get("messages") or [], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        digest = hashlib.sha256(raw).hexdigest()
        archive_id = digest[:24]
        safe_session = re.sub(r"[^a-zA-Z0-9_-]", "_", str(session_id or ""))
        directory = pathlib.Path(self._workspace_path) / ".workbench" / "sessions" / safe_session / "checkpoints"
        file_path = directory / f"{archive_id}.json.gz"
        if not file_path.exists():
            directory.mkdir(parents=True, exist_ok=True)
            with gzip.open(file_path, "wb") as handle:
                handle.write(raw)
        relative = file_path.relative_to(pathlib.Path(self._workspace_path)).as_posix()
        if not self._column_exists("transcript_archives", "id"):
            return {"id": archive_id, "path": str(file_path), "bytes": len(raw), "messageCount": len(input.get("messages") or [])}
        self.db.execute(
            "INSERT OR IGNORE INTO transcript_archives "
            "(id, project_id, session_id, file_path, content_hash, bytes, message_count, reason, summary_model, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (archive_id, session["project_id"], session_id, relative, digest, len(raw),
             len(input.get("messages") or []), input.get("reason") or "compaction", input.get("model") or "", iso_now()),
        )
        self.db.commit()
        return {"id": archive_id, "path": str(file_path), "bytes": len(raw), "messageCount": len(input.get("messages") or [])}

    def set_session_transcript(self, session_id, messages):
        if not self._column_exists("control_sessions", "model_transcript_json"):
            return
        self.db.execute(
            "UPDATE control_sessions SET model_transcript_json = ?, updated_at = ? WHERE id = ?",
            (_json_compact(messages or []), iso_now(), session_id),
        )
        self.db.commit()

    def record_model_request_usage(self, project_id, session_id, record):
        if not self._column_exists("model_request_usage", "id"):
            return
        columns = [
            "id", "project_id", "session_id", "provider", "model", "kind", "mode", "step_index",
            "prompt_tokens", "completion_tokens", "total_tokens", "cached_prompt_tokens", "cache_write_tokens",
            "cache_reported", "estimated_cost", "compacted", "duration_ms", "created_at",
        ]
        values = [
            _js_id("mreq"), project_id, session_id or None, record.get("provider", ""), record.get("model", ""),
            record.get("kind", "conversation"), record.get("mode") or None, int(record.get("stepIndex") or 0),
            int(record.get("promptTokens") or 0), int(record.get("completionTokens") or 0),
            int(record.get("totalTokens") or 0), int(record.get("cachedPromptTokens") or 0),
            int(record.get("cacheWriteTokens") or 0), 1 if record.get("cacheReported") else 0,
            float(record.get("estimatedCost") or 0), 1 if record.get("compacted") else 0,
            int(record.get("durationMs") or 0), iso_now(),
        ]
        if self._column_exists("model_request_usage", "catalog_hash"):
            columns.extend(["catalog_hash", "catalog_format_version"])
            values.extend([record.get("catalogHash") or "", int(record.get("catalogFormatVersion") or 0)])
        placeholders = ", ".join("?" for _ in columns)
        self.db.execute(
            f"INSERT INTO model_request_usage ({', '.join(columns)}) VALUES ({placeholders})", values
        )
        self.db.commit()

    def append_mcp_audit(self, project_id, server_id, server_name, tool_name, args, result, meta=None):
        """Record workbench/MCP tool side effects in the extended audit table."""
        if not self._column_exists("mcp_audit", "id"):
            return
        meta = meta or {}
        columns = ["id", "project_id", "server_id", "server_name", "tool_name", "args_json", "result_text", "created_at"]
        values = [
            _js_id("audit"), project_id, server_id, server_name, tool_name,
            json.dumps(args or {}, ensure_ascii=False, separators=(",", ":")), str(result or ""), iso_now(),
        ]
        for column, value in (
            ("session_id", meta.get("sessionId") or ""), ("turn_id", meta.get("turnId") or ""),
            ("step", int(meta.get("step") or 0)), ("tool_call_id", meta.get("toolCallId") or ""),
            ("status", meta.get("status") or "ok"), ("error_code", meta.get("errorCode") or ""),
        ):
            if self._column_exists("mcp_audit", column):
                columns.append(column)
                values.append(value)
        self.db.execute(
            f"INSERT INTO mcp_audit ({', '.join(columns)}) VALUES ({', '.join('?' for _ in columns)})", values
        )
        self.db.commit()

    # ---- deterministic memory refresh ------------------------------------

    def _save_memory_item(self, project_id, input):
        source_id = input.get("sourceId") or ""
        existing = self.db.execute(
            "SELECT * FROM memory_items WHERE project_id = ? AND layer = ? AND kind = ? "
            "AND COALESCE(source_id, '') = ? ORDER BY rowid ASC LIMIT 1",
            (project_id, input.get("layer") or "project", input.get("kind") or "", source_id),
        ).fetchone()
        now = iso_now()
        values = (
            input.get("title") or "", input.get("content") or "", input.get("businessUnitId") or None,
            input.get("versionId") or None, input.get("sourceKind") or None,
            input.get("confidence") if input.get("confidence") is not None else 1,
            input.get("status") or "active",
        )
        if existing:
            self.db.execute(
                "UPDATE memory_items SET title = ?, content = ?, business_unit_id = ?, version_id = ?, "
                "source_kind = ?, confidence = ?, status = ?, updated_at = ? WHERE id = ?",
                (*values, now, existing["id"]),
            )
            memory_id = existing["id"]
        else:
            memory_id = _js_id("mem")
            title, content, business_unit_id, version_id, source_kind, confidence, status = values
            self.db.execute(
                "INSERT INTO memory_items (id, project_id, layer, kind, title, content, business_unit_id, version_id, "
                "source_kind, source_id, confidence, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (memory_id, project_id, input.get("layer") or "project", input.get("kind") or "", title, content,
                 business_unit_id, version_id, source_kind, source_id, confidence, status, now, now),
            )
        return memory_id

    def refresh_project_memory(self, project_id):
        project = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not project:
            raise ValueError("项目不存在")
        repositories = [item for item in self._repository_views(project_id) if item.get("enabled")]
        docs = self.documents_list(project_id)
        requirements = self.requirements_list(project_id)
        versions = self.versions_list(project_id)
        units = self.business_units_list(project_id)
        flow_cards = self.flow_cards_list(project_id)
        overview_lines = [
            f"项目：{project['name']}" + (f"（{project['short_name']}）" if project["short_name"] else ""),
            f"摘要：{project['summary']}" if project["summary"] else "",
            f"阶段：{project['stage']} · 进度 {project['progress']}%",
            "业务单元：" + ("、".join(unit["name"] for unit in units) or "暂无"),
            "版本：" + ("、".join(f"{version.get('label')}（{version.get('releaseStatus')}）" for version in versions) or "暂无"),
            f"项目文档 {len(docs)} 份：" + ("、".join(f"{doc.get('title')}({doc.get('type')})" for doc in docs[:12]) or "暂无"),
        ]
        if repositories:
            repo_parts = []
            for repo in repositories:
                scope = intelligence.repository_scope_label(repo, units)
                index = repo.get("index") or {}
                tech = ""
                if index.get("framework"):
                    tech += f" · {index['framework']}"
                if index.get("uiLibrary"):
                    tech += f" · {index['uiLibrary']}"
                repo_parts.append(
                    f"{repo['name']}{'［' + repo['module'] + '］' if repo.get('module') else ''}（{scope}）"
                    f"{' · 分支 ' + repo['branch'] if repo.get('branch') else ''} · "
                    f"{'在线 Git' if repo.get('sourceType') == 'remote' else '本地目录'}{tech}"
                )
            overview_lines.append(f"代码库（{len(repositories)} 个）：" + "；".join(repo_parts))
        else:
            overview_lines.append("代码库：尚未配置")
        for repo in repositories[:12]:
            index = repo.get("index") or {}
            description = index.get("description") or repo.get("description")
            if description:
                overview_lines.append(f"{repo['name']} 说明：{description}")
        for repo in [item for item in repositories if (item.get("index") or {}).get("readme")][:4]:
            overview_lines.append(f"{repo['name']} README 摘录：\n{(repo.get('index') or {}).get('readme', '')[:400]}")
        overview = "\n".join(line for line in overview_lines if line)

        flow_lines = []
        for card in flow_cards[:12]:
            steps = [step.get("label") or "" for step in card.get("steps") or []]
            flow_lines.append(f"流程卡片「{card.get('title', '')}」：" + " → ".join(steps))
        for requirement in requirements[:30]:
            detail = self.get_requirement_detail(requirement["id"])
            flows = detail.get("designFlows") or [
                item.strip() for item in re.split(r"→|\r?\n", detail.get("designFlow") or "") if item.strip()
            ]
            if flows:
                short = " → ".join(flow[:60] + "…" if len(flow) > 60 else flow for flow in flows)
                flow_lines.append(f"[{requirement.get('versionLabel')}] {requirement.get('title')}：{short}")
        for repo in repositories:
            code_flows = (repo.get("index") or {}).get("coreFlows") or []
            if code_flows:
                flow_lines.append(f"{repo['name']} 代码链路：" + "；".join(code_flows[:8]))
        flows = "\n".join(flow_lines[:40]) or "暂无流程信息，请补充需求设计流程或项目文档。"

        architecture_lines = [
            "业务单元：" + ("、".join(f"{unit.get('name')}（{unit.get('status')}，{unit.get('owner')}）" for unit in units) or "暂无"),
            "版本结构：" + ("、".join(
                f"{version.get('label')}（{version.get('releaseStatus')}{'，当前' if version.get('isCurrent') else ''}）"
                for version in versions
            ) or "暂无"),
        ]
        for repo in repositories:
            index = repo.get("index")
            label = repo["name"] + (f"（{repo['module']}）" if repo.get("module") else "")
            if not index:
                architecture_lines.append(f"{label}：尚未建立索引")
                continue
            parts = [
                f"{label}{'[' + repo['branch'] + ']' if repo.get('branch') else ''}"
                f"{'（' + index.get('framework', '') + (' / ' + index['uiLibrary'] if index.get('uiLibrary') else '') + '）' if index.get('framework') else ''}"
                f"，共 {index.get('fileCount', 0)} 个文件；模块：" + ("、".join((index.get("modules") or [])[:16]) or "暂无"),
            ]
            constraints = index.get("frontendConstraints") or []
            if constraints:
                parts.append("前端约束：" + "；".join(constraints))
            design = [line for line in index.get("architecture") or [] if not re.match(r"^主要模块：", line)][:6]
            if design:
                parts.append("核心设计：" + "；".join(design))
            architecture_lines.append("；".join(parts))
        architecture = "\n".join(architecture_lines)

        core_links_parts = []
        for repo in repositories:
            index = repo.get("index")
            heading = f"## {repo['name']}" + (f" · {repo['module']}" if repo.get("module") else "") + (
                "" if repo.get("businessUnitIds") else " · 全项目"
            )
            if not index:
                core_links_parts.append(f"{heading}\n尚未建立索引")
                continue
            parts = [heading]
            if index.get("architecture"):
                parts.append("核心设计：" + "；".join(index["architecture"][:8]))
            if index.get("coreFlows"):
                parts.append("核心流程：" + "；".join(index["coreFlows"][:10]))
            if index.get("routes"):
                parts.append("路由：" + "、".join(index["routes"][:30]))
            if index.get("apis"):
                parts.append("接口调用：" + "、".join(index["apis"][:30]))
            if index.get("components"):
                parts.append("页面/组件：" + "、".join(index["components"][:30]))
            core_links_parts.append("\n".join(parts))
        core_links = "\n\n".join(core_links_parts) or "尚未配置代码库。"

        data_lines = []
        for repo in repositories:
            index = repo.get("index")
            if not index:
                continue
            if index.get("tables"):
                data_lines.append(f"{repo['name']} 数据模型/表：" + "、".join(index["tables"][:30]))
            if index.get("apis"):
                data_lines.append(f"{repo['name']} 接口：" + "、".join(index["apis"][:30]))
        for requirement in requirements[:20]:
            detail = self.get_requirement_detail(requirement["id"])
            impacts = [
                impact for impact in detail.get("designImpacts") or []
                if re.search(r"数据|接口|权限", f"{impact.get('dimension', '')} {impact.get('detail', '')}", re.I)
            ]
            if impacts:
                data_lines.append(
                    f"[{requirement.get('versionLabel')}] {requirement.get('title')}："
                    + "；".join(f"{impact.get('dimension', '')}-{(impact.get('detail') or '')[:80]}" for impact in impacts)
                )
        data_links = "\n".join(data_lines) or "暂无代码接口与数据模型信息。"
        existing_logic = self.get_existing_functionality_snapshot(project_id).get("summary", "")
        items = [
            ("project_overview", "项目概要", overview),
            ("project_existing_logic", "已有功能与原逻辑", existing_logic),
            ("project_flows", "功能流程", flows),
            ("project_architecture", "主线结构", architecture),
            ("project_core_links", "核心链路", core_links),
            ("project_data_links", "数据交互链路", data_links),
        ]
        for kind, title, content in items:
            self._save_memory_item(project_id, {
                "layer": "project", "kind": kind, "title": title, "content": content,
                "sourceKind": "auto", "sourceId": kind, "confidence": 1, "status": "active",
            })
        self.db.commit()
        try:
            self.evolve_project_knowledge(project_id, {"trigger": "auto"})
        except Exception:
            pass
        try:
            self.sync_memory(project_id)
        except Exception:
            pass
        return self.list_memory_items(project_id, layer="project")

    def refresh_version_memory(self, project_id, version_id):
        version = self.db.execute(
            "SELECT * FROM versions WHERE id = ? AND project_id = ?", (version_id, project_id)
        ).fetchone()
        if not version:
            raise ValueError("版本不存在")
        self.db.execute(
            "DELETE FROM memory_items WHERE project_id = ? AND layer = 'version' AND version_id = ?",
            (project_id, version_id),
        )
        requirements = [item for item in self.requirements_list(project_id) if item.get("versionLabel") == version["label"]]
        for requirement in requirements:
            detail = self.get_requirement_detail(requirement["id"])
            lines = [
                f"版本：{version['label']}",
                f"需求：{detail.get('title', '')}",
                f"摘要：{detail['summary']}" if detail.get("summary") else "",
                "需求点：\n" + "\n".join(
                    f"{index}. {point.get('title', '')}{'：' + point['detail'] if point.get('detail') else ''}"
                    for index, point in enumerate(detail.get("points") or [], 1)
                ) if detail.get("points") else "",
                f"设计逻辑：{detail['designLogic']}" if detail.get("designLogic") else "",
                "关键流程：\n" + "\n".join(
                    f"{index}. {flow}" for index, flow in enumerate(detail.get("designFlows") or [], 1)
                ) if detail.get("designFlows") else "",
                "影响范围：" + "；".join(
                    f"{impact.get('dimension', '')}：{impact.get('detail', '')}" for impact in detail.get("designImpacts") or []
                ) if detail.get("designImpacts") else "",
                f"设计说明：{detail['designNote']}" if detail.get("designNote") else "",
            ]
            content = "\n".join(line for line in lines if line)[:2600]
            self._save_memory_item(project_id, {
                "layer": "version", "kind": "requirement", "title": f"需求：{detail.get('title', '')}",
                "content": content, "businessUnitId": version["business_unit_id"], "versionId": version_id,
                "sourceKind": "requirement", "sourceId": requirement["id"],
                "confidence": 1 if detail.get("designStatus") == "已确认" else 0.7, "status": "active",
            })
        brp = self._get_brp(project_id, version_id)
        prd = self.get_prd(project_id, version_id)
        risks = self.list_risk_items(project_id, version_id)
        unit_repos = [
            repo for repo in self._repository_views(project_id, version["business_unit_id"])
            if repo.get("enabled")
        ]
        summary_lines = [
            f"版本：{version['label']}",
            f"发布状态：{version['release_status'] if 'release_status' in version.keys() and version['release_status'] else '未上线'}",
            f"需求 {len(requirements)} 条：" + ("、".join(item.get("title") or "" for item in requirements) or "暂无"),
            f"关联代码库（{len(unit_repos)} 个）：" + "、".join(
                f"{repo['name']}{'（' + repo['module'] + '）' if repo.get('module') else ''}"
                f"{'[' + repo['branch'] + ']' if repo.get('branch') else ''}" for repo in unit_repos
            ) if unit_repos else "",
            "BRP：已生成" if brp else "BRP：未生成",
            (f"PRD：已生成（{len(prd.get('screenshots') or [])} 张线上截图）" if prd.get("screenshots") else "PRD：已生成")
            if prd else "PRD：未生成",
            f"跨版本风险 {len(risks)} 条：" + "；".join(risk.get("title") or "" for risk in risks[:8])
            if risks else "跨版本风险：暂未发现",
        ]
        self._save_memory_item(project_id, {
            "layer": "version", "kind": "version_summary",
            "title": f"版本 {version['label']} 记忆摘要", "content": "\n".join(summary_lines),
            "businessUnitId": version["business_unit_id"], "versionId": version_id,
            "sourceKind": "auto", "sourceId": f"summary:{version_id}", "confidence": 1, "status": "active",
        })
        self.db.commit()
        try:
            self.sync_memory(project_id)
        except Exception:
            pass
        return self.list_memory_items(project_id, layer="version", version_id=version_id)

    def _memory_evolution_from_row(self, row):
        changes = []
        try:
            parsed = json.loads(row["changes_json"] or "[]")
            if isinstance(parsed, list):
                changes = [str(item) for item in parsed]
        except Exception:
            changes = []
        stats = {
            "repositories": 0, "indexedRepositories": 0, "frontendRepositories": 0,
            "requirements": 0, "confirmedRequirements": 0, "documents": 0,
            "routes": 0, "apis": 0, "tables": 0, "components": 0,
        }
        try:
            parsed = json.loads(row["stats_json"] or "{}")
            if isinstance(parsed, dict):
                for key in stats:
                    if isinstance(parsed.get(key), (int, float)) and not isinstance(parsed.get(key), bool):
                        stats[key] = parsed[key]
        except Exception:
            pass
        skill_updates = []
        try:
            parsed = json.loads(row["skill_updates_json"] or "[]")
            if isinstance(parsed, list):
                for item in parsed:
                    if isinstance(item, dict) and item.get("skillId") and item.get("skillName"):
                        skill_updates.append({
                            "skillId": str(item.get("skillId")), "skillName": str(item.get("skillName")),
                            "key": str(item.get("key") or ""), "versionNo": int(item.get("versionNo") or 0),
                        })
        except Exception:
            skill_updates = []
        return {
            "id": row["id"], "projectId": row["project_id"], "trigger": row["trigger"],
            "iteration": row["iteration"],
            "status": "unchanged" if row["status"] == "unchanged" else "applied",
            "summary": row["summary"], "changes": changes,
            "evidenceFingerprint": row["evidence_fingerprint"], "memoryContent": row["memory_content"],
            "skillInstructions": row["skill_instructions"], "skillId": row["skill_id"],
            "skillName": row["skill_name"] or "", "skillVersionNo": row["skill_version_no"] or 0,
            "skillUpdates": skill_updates, "stats": stats, "createdAt": row["created_at"],
        }

    def list_memory_evolution_runs(self, project_id, limit=12):
        count = max(1, min(100, int(limit or 12)))
        if not self._column_exists("memory_evolution_runs", "id"):
            return []
        rows = self.db.execute(
            "SELECT * FROM memory_evolution_runs WHERE project_id = ? ORDER BY iteration DESC, rowid DESC LIMIT ?",
            (project_id, count),
        ).fetchall()
        return [self._memory_evolution_from_row(row) for row in rows]

    def evolve_project_knowledge(self, project_id, options=None):
        """Evidence-driven project learning memory + builtin-skill addenda."""
        options = options or {}
        project = self.db.execute("SELECT id, name FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not project:
            raise ValueError("项目不存在")
        trigger = str(options.get("trigger") or "auto")[:60]
        repository_list = [repo for repo in self._repository_views(project_id) if repo.get("enabled")]
        units = self.business_units_list(project_id)
        requirements = [self.get_requirement_detail(item["id"]) for item in self.requirements_list(project_id)]
        documents = [{"title": item.get("title") or "", "type": item.get("type") or ""} for item in self.documents_list(project_id)]
        previous = (self.list_memory_evolution_runs(project_id, 1) or [None])[0]
        now = iso_now()
        iteration = (previous["iteration"] if previous else 0) + 1
        built = intelligence.build_project_learning_evolution({
            "projectName": project["name"], "iteration": iteration, "now": now,
            "repositories": repository_list, "units": units, "requirements": requirements, "documents": documents,
        })
        builtin_prefix = f"builtin:skill:{project_id}:"
        builtin_skills = [skill for skill in self.skills_list(project_id) if skill["id"].startswith("builtin:skill:")]
        evolvable_targets = [
            skill for skill in builtin_skills
            if built["skillAddenda"].get(skill["id"][len(builtin_prefix):])
        ]
        has_evidence = built["stats"]["indexedRepositories"] > 0 or built["stats"]["requirements"] > 0
        if not has_evidence:
            summary = "暂无可用于自迭代的已索引代码库或需求证据；请先加载代码记忆或录入需求。"
            if previous:
                return {**previous, "status": "unchanged", "summary": summary, "createdAt": now}
            return {
                "id": "", "projectId": project_id, "trigger": trigger, "iteration": 0, "status": "unchanged",
                "summary": summary, "changes": [], "evidenceFingerprint": built["evidenceFingerprint"],
                "memoryContent": "", "skillInstructions": "", "skillId": "", "skillName": "",
                "skillVersionNo": 0, "skillUpdates": [], "stats": built["stats"], "createdAt": now,
            }
        builtins_applied = bool(
            previous and previous["skillUpdates"] and builtin_skills and all(
                f"自动迭代第 {previous['iteration']} 版" in (skill.get("instructions") or "") for skill in builtin_skills
            )
        )
        if not options.get("force") and previous and previous["evidenceFingerprint"] == built["evidenceFingerprint"] and builtins_applied:
            return {
                **previous, "trigger": trigger, "status": "unchanged",
                "summary": f"证据未变化，保持第 {previous['iteration']} 版；未重复写入记忆或内置技能版本。",
                "createdAt": now,
            }
        changes = []
        if not previous:
            changes.append(f"首次建立项目学习记忆，并为 {len(evolvable_targets)} 个内置技能生成项目自学习补充")
        else:
            def meaningful_lines(text):
                return {
                    line.strip() for line in (text or "").split("\n")
                    if line.strip() and not line.strip().startswith(("#", ">"))
                }
            previous_lines = meaningful_lines(previous.get("memoryContent"))
            next_lines = meaningful_lines(built["memoryContent"])
            added = [line for line in next_lines if line not in previous_lines]
            removed = [line for line in previous_lines if line not in next_lines]
            if added:
                changes.append("新增或更新 " + str(len(added)) + " 条要点：" + "；".join(
                    line[:95] + "…" if len(line) > 96 else line for line in added[:3]
                ))
            if removed:
                changes.append("移除或替换 " + str(len(removed)) + " 条旧要点：" + "；".join(
                    line[:95] + "…" if len(line) > 96 else line for line in removed[:2]
                ))
            if evolvable_targets:
                changes.append(
                    f"同步优化 {len(evolvable_targets)} 个内置技能的项目补充层（"
                    + "、".join(skill["name"] for skill in evolvable_targets) + "）；自定义技能未被修改"
                )
            if not changes:
                changes.append("证据指纹变化，刷新迭代版本元数据")
        summary = (
            f"第 {iteration} 次自我迭代：基于 {built['stats']['repositories']} 个代码库"
            f"（{built['stats']['indexedRepositories']} 个已索引、{built['stats']['frontendRepositories']} 个前端）"
            f"与 {built['stats']['requirements']} 条需求（{built['stats']['confirmedRequirements']} 条已确认），"
            f"刷新项目学习记忆并优化 {len(evolvable_targets)} 个内置技能的项目补充层（自定义技能不变）。"
        )
        run_id = _js_id("evolve")
        skill_updates = []
        try:
            self._save_memory_item(project_id, {
                "layer": "project", "kind": "project_learnings", "title": "项目学习记忆（自动迭代）",
                "content": built["memoryContent"], "sourceKind": "evolution", "sourceId": "project_learnings",
                "confidence": 0.9, "status": "active",
            })
            for skill in evolvable_targets:
                key = skill["id"][len(builtin_prefix):] if skill["id"].startswith(builtin_prefix) else ""
                addendum = built["skillAddenda"].get(key)
                if not addendum:
                    continue
                base = _SELF_EVOLUTION_STRIP_RE.sub("", skill.get("instructions") or "").rstrip()
                next_instructions = f"{base}\n\n{addendum}"
                if next_instructions == skill.get("instructions"):
                    continue
                self.db.execute(
                    "UPDATE skills SET instructions = ?, updated_at = ? WHERE id = ?",
                    (next_instructions, now, skill["id"]),
                )
                updated = self._skill(skill["id"])
                self._record_capability_version(
                    project_id, "skill", skill["id"], updated, f"自迭代 #{iteration} · 内置技能项目补充"
                )
                max_version = self.db.execute(
                    "SELECT COALESCE(MAX(version_no), 0) FROM capability_versions "
                    "WHERE project_id = ? AND entity_type = 'skill' AND entity_id = ?", (project_id, skill["id"])
                ).fetchone()[0]
                skill_updates.append({
                    "skillId": skill["id"], "skillName": skill["name"], "key": key, "versionNo": int(max_version),
                })
            first_update = skill_updates[0] if skill_updates else None
            self.db.execute(
                "INSERT INTO memory_evolution_runs (id, project_id, trigger, iteration, status, summary, changes_json, "
                "evidence_fingerprint, memory_content, skill_instructions, skill_id, skill_name, skill_version_no, "
                "skill_updates_json, stats_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (run_id, project_id, trigger, iteration, "applied", summary, _json_compact(changes),
                 built["evidenceFingerprint"], built["memoryContent"], built["skillInstructions"],
                 (first_update or {}).get("skillId") or "", (first_update or {}).get("skillName") or "",
                 (first_update or {}).get("versionNo") or 0, _json_compact(skill_updates),
                 _json_compact(built["stats"]), now),
            )
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        first_update = skill_updates[0] if skill_updates else None
        return {
            "id": run_id, "projectId": project_id, "trigger": trigger, "iteration": iteration,
            "status": "applied", "summary": summary, "changes": changes,
            "evidenceFingerprint": built["evidenceFingerprint"], "memoryContent": built["memoryContent"],
            "skillInstructions": built["skillInstructions"],
            "skillId": (first_update or {}).get("skillId") or "",
            "skillName": (first_update or {}).get("skillName") or "",
            "skillVersionNo": (first_update or {}).get("versionNo") or 0,
            "skillUpdates": skill_updates, "stats": built["stats"], "createdAt": now,
        }

    def refresh_session_memory(self, project_id, session_id, options=None):
        options = options or {}
        session = self.db.execute(
            "SELECT * FROM control_sessions WHERE id = ? AND project_id = ?", (session_id, project_id)
        ).fetchone()
        if not session:
            return None
        messages = [{
            "role": row["role"], "text": row["text"],
        } for row in self.db.execute(
            "SELECT role, text FROM control_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
            (session_id,),
        ).fetchall()]
        first_user = next((item for item in messages if item["role"] == "user"), None)
        last_user = next((item for item in reversed(messages) if item["role"] == "user"), None)
        last_assistant = next((item for item in reversed(messages) if item["role"] == "assistant"), None)
        content = "\n".join(filter(None, [
            f"当前任务：{(first_user['text'] if first_user else session['title'] or '当前会话')[:400]}",
            f"会话标题：{session['title'] or '当前会话'}",
            f"最近用户输入：{last_user['text'][:500]}" if last_user else "",
            f"最近回复结论：\n\n{last_assistant['text'][:1400]}" if last_assistant else "最近回复结论：暂无",
        ]))
        memory_id = self._save_memory_item(project_id, {
            "layer": "session", "kind": "session_context", "title": session["title"] or "当前会话",
            "content": content, "versionId": options.get("versionId") or None,
            "businessUnitId": options.get("businessUnitId") or None, "sourceKind": "session",
            "sourceId": session_id, "confidence": 1, "status": "active",
        })
        self.db.commit()
        try:
            self.sync_memory(project_id)
        except Exception:
            pass
        for item in self.list_memory_items(project_id, layer="session"):
            if item["id"] == memory_id:
                return item
        return None

    def save_memory_settings(self, input):
        current = self.get_memory_settings()
        next_settings = {
            key: str((input or {}).get(key) if (input or {}).get(key) is not None else current.get(key, "")).strip()
            for key in ("persona", "boundaries", "rules")
        }
        self._set_setting("ai_memory_settings", json.dumps(next_settings, ensure_ascii=False))
        self.db.commit()
        return next_settings

    # ---- version split write ---------------------------------------------

    def split_version_points(self, project_id, input):
        input = input or {}
        source = self.db.execute(
            "SELECT * FROM versions WHERE id = ? AND project_id = ?", (input.get("sourceVersionId"), project_id)
        ).fetchone()
        if not source:
            raise ValueError("源版本不存在")
        raw_ids = input.get("pointIds") or []
        point_ids = []
        for raw in raw_ids if isinstance(raw_ids, list) else []:
            cleaned = str(raw or "").strip()
            if cleaned and cleaned not in point_ids:
                point_ids.append(cleaned)
        if not point_ids:
            raise ValueError("至少选择一个要拆出的需求点")
        placeholders = ", ".join("?" for _ in point_ids)
        points = self.db.execute(
            "SELECT rp.id, rp.title, rp.version_id AS point_version_id, rp.version_history_json, "
            "r.id AS requirement_id, r.title AS requirement_title, r.version_id AS requirement_version_id "
            "FROM requirement_points rp JOIN requirements r ON r.id = rp.requirement_id "
            f"WHERE r.project_id = ? AND rp.id IN ({placeholders}) "
            "ORDER BY r.created_at ASC, rp.position ASC, rp.rowid ASC",
            (project_id, *point_ids),
        ).fetchall()
        if len(points) != len(point_ids):
            raise ValueError("部分需求点不存在或不属于当前项目")
        for point in points:
            resolved_version_id = point["point_version_id"] or point["requirement_version_id"]
            if resolved_version_id != source["id"]:
                raise ValueError(f"需求点「{point['title']}」当前不属于源版本「{source['label']}」")
        target_version = None
        new_label = str(input.get("newVersionLabel") or "").strip()
        if new_label:
            target_version = self.create_version(project_id, {
                "label": new_label, "summary": f"从 {source['label']} 拆分",
                "businessUnitId": source["business_unit_id"] or "", "releaseStatus": "未上线",
            })
            to_version_id = target_version["id"]
            to_label = target_version["label"]
        elif input.get("targetVersionId") == "unscheduled":
            to_version_id = "unscheduled"
            to_label = "未排期"
        else:
            target = self.db.execute(
                "SELECT * FROM versions WHERE id = ? AND project_id = ?",
                (input.get("targetVersionId") or "", project_id),
            ).fetchone()
            if not target:
                raise ValueError("目标版本不存在")
            if target["id"] == source["id"]:
                raise ValueError("目标版本不能与源版本相同")
            if (target["business_unit_id"] or "") != (source["business_unit_id"] or ""):
                raise ValueError("只能拆分到同一业务单元下的版本或未排期")
            to_version_id = target["id"]
            to_label = target["label"]
        now = iso_now()
        record_id = _js_id("split")
        moved = [{
            "requirementId": point["requirement_id"], "requirementTitle": point["requirement_title"],
            "pointId": point["id"], "pointTitle": point["title"],
        } for point in points]
        try:
            history_by_requirement = {}
            for point in points:
                history = _parse_list(point["version_history_json"] or "[]")
                history.insert(0, {
                    "at": now, "fromVersionId": source["id"], "fromLabel": source["label"],
                    "toVersionId": to_version_id, "toLabel": to_label,
                })
                self.db.execute(
                    "UPDATE requirement_points SET version_id = ?, version_history_json = ? WHERE id = ?",
                    (to_version_id, _json_compact(history), point["id"]),
                )
                history_by_requirement.setdefault(point["requirement_id"], []).append(
                    f"需求点「{point['title']}」从 {source['label']} 拆分到 {to_label}"
                )
            for requirement_id, lines in history_by_requirement.items():
                self._insert_requirement_history(requirement_id, "拆分", "；".join(lines))
                self.db.execute("UPDATE requirements SET updated_at = ? WHERE id = ?", (now, requirement_id))
            self.db.execute(
                "INSERT INTO version_splits (id, project_id, business_unit_id, from_version_id, from_label, "
                "to_version_id, to_label, points_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (record_id, project_id, source["business_unit_id"] or None, source["id"], source["label"],
                 to_version_id, to_label, _json_compact(moved), now),
            )
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        record = {
            "id": record_id, "projectId": project_id, "fromVersionId": source["id"],
            "fromLabel": source["label"], "toVersionId": to_version_id, "toLabel": to_label,
            "points": moved, "createdAt": now,
        }
        result = {"fromLabel": source["label"], "toLabel": to_label, "moved": len(moved), "record": record}
        if target_version is not None:
            result["version"] = target_version
        return result

    # ---- workflow execution / run persistence ---------------------------

    def create_workflow_run(self, project_id, workflow_id, workflow_name, input_text, output, steps, status):
        run_id = _js_id("run")
        created_at = iso_now()
        self.db.execute(
            "INSERT INTO workflow_runs (id, project_id, workflow_id, workflow_name, input, output, step_log_json, status, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (run_id, project_id, workflow_id, workflow_name, input_text, output, _json_compact(steps), status, created_at),
        )
        self.db.commit()
        return {
            "id": run_id, "workflowId": workflow_id, "workflowName": workflow_name,
            "input": input_text, "output": output, "steps": steps, "status": status, "createdAt": created_at,
        }

    def list_workflow_runs(self, project_id, workflow_id=None):
        if not self._column_exists("workflow_runs", "id"):
            return []
        if workflow_id:
            rows = self.db.execute(
                "SELECT * FROM workflow_runs WHERE project_id = ? AND workflow_id = ? ORDER BY created_at DESC, rowid DESC",
                (project_id, workflow_id),
            ).fetchall()
        else:
            rows = self.db.execute(
                "SELECT * FROM workflow_runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC", (project_id,)
            ).fetchall()
        return [{
            "id": row["id"], "workflowId": row["workflow_id"], "workflowName": row["workflow_name"],
            "input": row["input"], "output": row["output"], "steps": _parse_list(row["step_log_json"] or "[]"),
            "status": row["status"], "createdAt": row["created_at"],
        } for row in rows]

    def set_workflow_last_run(self, workflow_id, timestamp):
        self.db.execute("UPDATE workflows SET last_run_at = ? WHERE id = ?", (timestamp, workflow_id))
        self.db.commit()

    def record_model_usage(self, project_id, session_id, provider, model, usage):
        if not self._column_exists("model_usage", "id"):
            return
        usage = usage or {}
        prompt = int(usage.get("promptTokens") or 0)
        completion = int(usage.get("completionTokens") or 0)
        cached = int(usage.get("cachedPromptTokens") or 0)
        cache_write = int(usage.get("cacheWriteTokens") or 0)
        cache_reported = usage.get("cacheReported")
        if cache_reported is None:
            cache_reported = cached > 0
        self.db.execute(
            "INSERT INTO model_usage (id, project_id, session_id, provider, model, prompt_tokens, completion_tokens, "
            "total_tokens, estimated_cost, cached_prompt_tokens, cache_write_tokens, cache_reported, steps, tool_calls, "
            "duration_ms, context_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (_js_id("usage"), project_id, session_id or None, provider, model, prompt, completion, prompt + completion,
             float(usage.get("estimatedCost") or 0), cached, cache_write, 1 if cache_reported else 0, 0, 0, 0, 0, iso_now()),
        )
        self.db.commit()

    def run_workflow(self, project_id, workflow_id, input_text, config, api_key):
        workflow = next((item for item in self.workflows_list(project_id) if item.get("id") == workflow_id), None)
        if not workflow:
            raise ValueError("工作流不存在")
        if not workflow.get("enabled"):
            raise ValueError("工作流已停用")
        if not str(input_text or "").strip():
            raise ValueError("请输入工作流输入")
        steps = workflow.get("steps") or [workflow.get("name") or ""]
        logs = []
        previous = ""
        usage = {
            "promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "estimatedCost": 0,
            "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": True,
        }
        for step in steps:
            if (config or {}).get("provider") == "demo":
                output = f"[演示] 已完成步骤「{step}」，基于输入与上一步产出继续推进。"
            else:
                response = None
                last_error = None
                for _attempt in range(2):
                    try:
                        response = ai_client.chat_completion(
                            config or {}, api_key, [
                                {
                                    "role": "system",
                                    "content": f"你是 AI 工作台的工作流执行助手。工作流：{workflow.get('name', '')}\n"
                                               f"{workflow.get('description', '')}\n只完成当前步骤，输出简洁结果。",
                                },
                                {
                                    "role": "user",
                                    "content": f"用户输入：{input_text}\n\n当前步骤：{step}\n\n上一步输出：{previous or '无'}\n\n请输出当前步骤结果。",
                                },
                            ],
                            [],
                        )
                        break
                    except Exception as error:
                        last_error = error
                if response is None:
                    raise last_error or RuntimeError("工作流步骤执行失败")
                output = response.get("content") or "（无输出）"
                step_usage = dict(response.get("usage") or {})
                step_usage["estimatedCost"] = ai_client.estimate_usage_cost(step_usage, config or {})
                usage["promptTokens"] += int(step_usage.get("promptTokens") or 0)
                usage["completionTokens"] += int(step_usage.get("completionTokens") or 0)
                usage["totalTokens"] += int(step_usage.get("totalTokens") or 0)
                usage["estimatedCost"] = round(usage["estimatedCost"] + step_usage.get("estimatedCost", 0), 6)
                usage["cachedPromptTokens"] += int(step_usage.get("cachedPromptTokens") or 0)
                usage["cacheWriteTokens"] += int(step_usage.get("cacheWriteTokens") or 0)
                usage["cacheReported"] = bool(usage.get("cacheReported")) and step_usage.get("cacheReported") is True
            logs.append({"step": step, "output": output})
            previous = output
        run = self.create_workflow_run(
            project_id, workflow["id"], workflow.get("name") or "", str(input_text or ""), previous, logs, "completed"
        )
        if usage["totalTokens"] > 0:
            self.record_model_usage(
                project_id, None, (config or {}).get("provider", ""), (config or {}).get("model", ""), usage
            )
        return {"run": run, "usage": usage}

    def workflow_scheduler_tick(self, config, api_key):
        now = datetime.datetime.now().astimezone()
        today = now.strftime("%Y-%m-%d")
        local_time = now.strftime("%H:%M")
        now_iso = iso_now()
        ran = []
        for project in self.projects_list():
            for workflow in self.workflows_list(project["id"]):
                if not (
                    workflow.get("enabled") and workflow.get("triggerType") == "daily"
                    and workflow.get("triggerTime") and workflow["triggerTime"] <= local_time
                    and not str(workflow.get("lastRunAt") or "").startswith(today)
                ):
                    continue
                self.set_workflow_last_run(workflow["id"], now_iso)
                try:
                    self.run_workflow(
                        project["id"], workflow["id"],
                        f"定时运行：{workflow.get('description') or workflow.get('name', '')}", config, api_key,
                    )
                    ran.append(workflow["id"])
                except Exception:
                    # Next calendar day retries; avoid every 30s retry loops.
                    pass
        return {"ok": True, "ran": ran}

    @property
    def _workspace_path(self):
        if isinstance(self.db_path, str) and self.db_path:
            return str(pathlib.Path(self.db_path).parent.parent)
        return ""

    def capability_template_export(self, project_id, entity_type, entity_id):
        if entity_type == "skill":
            entity = next((item for item in self.skills_list(project_id) if item["id"] == entity_id), None)
            if not entity:
                raise ValueError("能力不存在")
            return {"schemaVersion": 1, "entityType": "skill", "name": entity["name"], "description": entity["description"], "instructions": entity.get("instructions") or "", "enabled": bool(entity.get("enabled"))}
        if entity_type == "workflow":
            entity = next((item for item in self.workflows_list(project_id) if item["id"] == entity_id), None)
            if not entity:
                raise ValueError("能力不存在")
            return {"schemaVersion": 1, "entityType": "workflow", "name": entity["name"], "description": entity["description"], "steps": entity.get("steps") or [], "enabled": bool(entity.get("enabled"))}
        raise ValueError("不支持的能力类型")

    def capability_template_import(self, project_id, target_type, data):
        data = data if isinstance(data, dict) else {}
        if int(data.get("schemaVersion") or 0) != 1 or not str(data.get("name") or "").strip():
            raise ValueError("模板文件格式无效")
        name = f"{str(data.get('name')).strip()}（模板导入）"
        if data.get("entityType") == "workflow":
            entity = self.create_workflow(project_id, {
                "name": name, "description": data.get("description") or "",
                "steps": data.get("steps") if isinstance(data.get("steps"), list) else [], "enabled": data.get("enabled") is not False,
            })
            return {"type": "workflow", "entity": entity}
        if data.get("entityType") == "skill":
            entity = self.create_skill(project_id, {
                "name": name, "description": data.get("description") or "", "instructions": data.get("instructions") or "",
                "enabled": data.get("enabled") is not False,
            })
            return {"type": "skill", "entity": entity}
        raise ValueError(f"模板类型与目标不匹配：{target_type}")

    def upload_skill(self, project_id, file_name, raw):
        parsed = parse_skill_upload(file_name, raw)
        return self.create_skill(project_id, {
            "name": parsed["name"], "description": parsed["description"], "instructions": parsed["instructions"], "enabled": True,
        })

    def _default_version_label(self, project_id):
        index = 1
        while self.db.execute(
            "SELECT id FROM versions WHERE project_id = ? AND label = ?", (project_id, f"v0.{index}")
        ).fetchone():
            index += 1
        return f"v0.{index}"

    def _ensure_folder(self, project_id, parent_id, name):
        if parent_id:
            row = self.db.execute(
                "SELECT id FROM document_folders WHERE project_id = ? AND parent_id = ? AND name = ? "
                "ORDER BY rowid ASC LIMIT 1", (project_id, parent_id, name)
            ).fetchone()
        else:
            row = self.db.execute(
                "SELECT id FROM document_folders WHERE project_id = ? AND parent_id IS NULL AND name = ? "
                "ORDER BY rowid ASC LIMIT 1", (project_id, name)
            ).fetchone()
        if row:
            return row["id"]
        folder_id = _js_id("folder")
        now = iso_now()
        max_position = self.db.execute(
            "SELECT COALESCE(MAX(position), -1) FROM document_folders WHERE project_id = ? AND parent_id IS ?",
            (project_id, parent_id),
        ).fetchone()[0]
        self.db.execute(
            "INSERT INTO document_folders (id, project_id, parent_id, name, position, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (folder_id, project_id, parent_id, name, int(max_position) + 1, now, now),
        )
        return folder_id

    def resolve_document_context(self, project_id, input=None):
        input = input or {}
        project = self.db.execute(
            "SELECT id, current_version_id FROM projects WHERE id = ?", (project_id,)
        ).fetchone()
        if not project:
            raise ValueError("项目不存在")
        version = None
        if input.get("versionId"):
            version = self.db.execute(
                "SELECT * FROM versions WHERE id = ? AND project_id = ?", (input["versionId"], project_id)
            ).fetchone()
        if version is None and input.get("businessUnitId"):
            unit = self.db.execute(
                "SELECT id FROM business_units WHERE id = ? AND project_id = ?",
                (input["businessUnitId"], project_id),
            ).fetchone()
            if not unit:
                raise ValueError("业务单元不存在")
            if project["current_version_id"]:
                current = self.db.execute(
                    "SELECT * FROM versions WHERE id = ? AND project_id = ?",
                    (project["current_version_id"], project_id),
                ).fetchone()
                if current and current["business_unit_id"] == input["businessUnitId"]:
                    version = current
            if version is None:
                version = self.db.execute(
                    "SELECT * FROM versions WHERE project_id = ? AND business_unit_id = ? ORDER BY rowid DESC LIMIT 1",
                    (project_id, input["businessUnitId"]),
                ).fetchone()
            if version is None:
                created = self.create_version(project_id, {
                    "label": self._default_version_label(project_id),
                    "summary": "默认版本（自动创建）", "businessUnitId": input["businessUnitId"],
                })
                version = self.db.execute("SELECT * FROM versions WHERE id = ?", (created["id"],)).fetchone()
        if version is None and project["current_version_id"]:
            version = self.db.execute(
                "SELECT * FROM versions WHERE id = ? AND project_id = ?",
                (project["current_version_id"], project_id),
            ).fetchone()
        if version is None:
            version = self.db.execute(
                "SELECT * FROM versions WHERE project_id = ? ORDER BY rowid DESC LIMIT 1", (project_id,)
            ).fetchone()
        if version is None:
            unit = self.db.execute(
                "SELECT * FROM business_units WHERE project_id = ? ORDER BY rowid ASC LIMIT 1", (project_id,)
            ).fetchone()
            if not unit:
                unit_id = _js_id("bu")
                now = iso_now()
                self.db.execute(
                    "INSERT INTO business_units (id, project_id, name, description, owner, status, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (unit_id, project_id, "主业务单元", "项目默认业务单元", "我", "进行中", now),
                )
                unit = self.db.execute("SELECT * FROM business_units WHERE id = ?", (unit_id,)).fetchone()
            if not unit:
                raise ValueError("无法创建默认业务单元")
            created = self.create_version(project_id, {
                "label": self._default_version_label(project_id),
                "summary": "默认版本（自动创建）", "businessUnitId": unit["id"],
            })
            version = self.db.execute("SELECT * FROM versions WHERE id = ?", (created["id"],)).fetchone()
        if version is None:
            raise ValueError("无法创建默认版本")
        if not project["current_version_id"]:
            self.db.execute(
                "UPDATE projects SET current_version_id = ?, updated_at = ? WHERE id = ?",
                (version["id"], iso_now(), project_id),
            )
        unit = self.db.execute(
            "SELECT * FROM business_units WHERE id = ?", (version["business_unit_id"],)
        ).fetchone()
        unit_name = (unit["name"] if unit else None) or "主业务单元"
        unit_folder_id = self._ensure_folder(project_id, None, unit_name)
        version_folder_id = self._ensure_folder(project_id, unit_folder_id, version["label"])
        return {
            "businessUnitId": version["business_unit_id"], "versionId": version["id"],
            "folderId": version_folder_id, "unitName": unit_name, "versionLabel": version["label"],
        }

    # ---- projects / builtin capability seeding ----------------------------

    def create_project(self, input):
        name = str((input or {}).get("name") or "").strip()
        if not name:
            raise ValueError("项目名称不能为空")
        now = iso_now()
        project_id = _js_id("p")
        raw_short = str((input or {}).get("shortName") or name).strip()
        short_name = raw_short[:12]
        summary = str((input or {}).get("summary") or "").strip() or "新建项目，等待补充目标与范围。"
        stage = str((input or {}).get("stage") or "").strip() or "启动"
        color = (input or {}).get("color") or "#0b7285"
        self.db.execute(
            "INSERT INTO projects (id, name, short_name, summary, stage, progress, color, current_version_id, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (project_id, name, short_name, summary, stage, 0, color, None, now, now),
        )
        unit_id = _js_id("bu")
        self.db.execute(
            "INSERT INTO business_units (id, project_id, name, description, owner, status, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (unit_id, project_id, "主业务单元", "项目创建时自动生成，可在后续阶段继续维护。", "我", "进行中", now),
        )
        version_id = _js_id("version")
        self.db.execute(
            "INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, status, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (version_id, project_id, unit_id, "v0.1", "刚刚", "初始版本", "规划", now, now),
        )
        self.db.execute("UPDATE projects SET current_version_id = ? WHERE id = ?", (version_id, project_id))
        self.db.execute(
            "INSERT INTO project_environments (id, project_id, name, kind, base_url, is_current, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (_js_id("env"), project_id, "默认环境", "本地", "", 1, now, now),
        )
        self._set_setting("current_project_id", project_id)
        self.db.commit()
        self._seed_builtin_capabilities(project_id)
        self.db.commit()
        self.create_control_session(project_id, "execute")
        row = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        return self._project_summary(row)

    def _seed_builtin_capabilities(self, project_id):
        marker = f"builtin_capabilities_v7:{project_id}"
        if self._setting(marker):
            return
        now = iso_now()
        skills = json.loads(
            pathlib.Path(__file__).with_name("builtin_skills.json").read_text(encoding="utf-8")
        )
        addendum_pattern = re.compile(
            r"<!-- SELF_EVOLUTION_ADDENDUM_START -->[\s\S]*?<!-- SELF_EVOLUTION_ADDENDUM_END -->"
        )
        strip_pattern = re.compile(
            r"\n*<!-- SELF_EVOLUTION_ADDENDUM_START -->[\s\S]*?<!-- SELF_EVOLUTION_ADDENDUM_END -->\n*"
        )
        for skill in skills:
            skill_id = f"builtin:skill:{project_id}:{skill['key']}"
            existing = self.db.execute("SELECT * FROM skills WHERE id = ?", (skill_id,)).fetchone()
            if existing:
                block = addendum_pattern.search(existing["instructions"] or "")
                addendum = block.group(0) if block else ""
                base = strip_pattern.sub("", existing["instructions"] or "").rstrip()
                if (
                    existing["name"] == skill["name"] and existing["description"] == skill["description"]
                    and base == skill["instructions"]
                ):
                    continue
                self._record_capability_version(
                    project_id, "skill", skill_id, self._skill(skill_id), "发布前版本"
                )
                instructions = f"{skill['instructions']}\n\n{addendum}" if addendum else skill["instructions"]
                self.db.execute(
                    "UPDATE skills SET name = ?, description = ?, instructions = ?, updated_at = ? WHERE id = ?",
                    (skill["name"], skill["description"], instructions, now, skill_id),
                )
                self._record_capability_version(
                    project_id, "skill", skill_id, self._skill(skill_id), "正式版 enterprise-v6"
                )
            else:
                self.db.execute(
                    "INSERT OR IGNORE INTO skills (id, project_id, name, description, instructions, enabled, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (skill_id, project_id, skill["name"], skill["description"], skill["instructions"], 1, now, now),
                )
                self._record_capability_version(
                    project_id, "skill", skill_id, self._skill(skill_id), "正式版 enterprise-v6"
                )
        workspace_path = self._workspace_path
        db_path = (pathlib.Path(workspace_path) / ".workbench" / "workbench.db").as_posix()
        builtin_servers = [
            ("database", "工作台数据库（SQLite / DBHub）", "stdio", "npx",
             ["-y", "@bytebase/dbhub@latest", "--dsn", f"sqlite:///{db_path}"], 1),
            ("filesystem", "工作台文件系统", "stdio", "npx",
             ["-y", "@modelcontextprotocol/server-filesystem", workspace_path], 1),
            ("browser", "产品原型与网页走查（Playwright）", "stdio", "npx",
             ["-y", "@playwright/mcp@latest"], 1),
            ("memory", "项目记忆（Memory）", "stdio", "npx",
             ["-y", "@modelcontextprotocol/server-memory"], 1),
            ("search", "产品调研搜索（Brave，需配置搜索密钥）", "stdio", "npx",
             ["-y", "@modelcontextprotocol/server-brave-search"], 0),
        ]
        for key, name, transport, command, args, enabled in builtin_servers:
            self.db.execute(
                "INSERT OR IGNORE INTO mcp_servers "
                "(id, project_id, name, transport, command, args_json, env_json, allowed_tools_json, enabled, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, '{}', '[]', ?, ?, ?)",
                (f"builtin:mcp:{project_id}:{key}", project_id, name, transport, command,
                 _json_compact(args), enabled, now, now),
            )
        self._set_setting(marker, "1")

    # ---- code repositories / existing functionality -----------------------

    @staticmethod
    def _parse_code_index(raw):
        if not raw:
            return None
        try:
            parsed = json.loads(raw)
        except Exception:
            return None
        if isinstance(parsed, dict) and isinstance(parsed.get("fileCount"), (int, float)) and not isinstance(parsed.get("fileCount"), bool):
            return parsed
        return None

    def code_repositories_list(self, project_id=None):
        rows = self.db.execute("SELECT * FROM code_repositories ORDER BY rowid ASC").fetchall()
        unit_projects = {row["id"]: row["project_id"] for row in self.db.execute("SELECT id, project_id FROM business_units").fetchall()}
        binding_rows = self.db.execute("SELECT * FROM code_repository_bindings ORDER BY rowid ASC").fetchall()
        branch_heads = {(row["repository_id"], row["branch"]): row for row in self.db.execute("SELECT * FROM code_repository_branches").fetchall()}
        indexes = {(row["repository_id"], row["commit_sha"]): row for row in self.db.execute("SELECT * FROM code_repository_indexes").fetchall()}
        bindings_by_repository = {}
        for binding in binding_rows:
            if binding["business_unit_id"] not in unit_projects:
                continue
            bindings_by_repository.setdefault(binding["repository_id"], []).append(binding)
        result = []
        for row in rows:
            all_bindings = bindings_by_repository.get(row["id"]) or []
            scoped_bindings = [b for b in all_bindings if unit_projects.get(b["business_unit_id"]) == project_id] if project_id else list(all_bindings)
            if project_id and not scoped_bindings:
                continue
            bindings = []
            for binding in all_bindings:
                head = branch_heads.get((binding["repository_id"], binding["branch"]))
                index_row = indexes.get((binding["repository_id"], head["commit_sha"])) if head else None
                parsed_index = self._parse_code_index(index_row["index_json"] if index_row else "")
                item_binding = {
                    "projectId": unit_projects.get(binding["business_unit_id"], ""),
                    "businessUnitId": binding["business_unit_id"], "branch": binding["branch"] or "",
                    "commit": head["commit_sha"] if head else "",
                    "lastIndexedAt": index_row["indexed_at"] if index_row else "",
                }
                if parsed_index is not None:
                    item_binding["index"] = parsed_index
                bindings.append(item_binding)
            primary_row = scoped_bindings[0] if scoped_bindings else (all_bindings[0] if all_bindings else None)
            primary = None
            if primary_row:
                primary = next((b for b in bindings if b["projectId"] == unit_projects.get(primary_row["business_unit_id"]) and b["businessUnitId"] == primary_row["business_unit_id"] and b["branch"] == primary_row["branch"]), None)
            legacy_index = primary.get("index") if primary else (None if all_bindings else self._parse_code_index(row["index_json"]))
            item = {
                "id": row["id"],
                "projectId": (unit_projects.get(primary_row["business_unit_id"]) if primary_row else (project_id or row["project_id"])) or "",
                "name": row["name"], "path": row["path"],
                "sourceType": "remote" if row["source_type"] == "remote" else "local",
                "remoteUrl": row["remote_url"] or "",
                "businessUnitId": primary_row["business_unit_id"] if primary_row else None,
                "businessUnitIds": list(dict.fromkeys(b["business_unit_id"] for b in scoped_bindings)),
                "module": row["module"] or "", "branch": primary_row["branch"] if primary_row else (row["branch"] or ""),
                "description": row["description"] or "", "enabled": row["enabled"] != 0,
                "lastIndexedAt": primary["lastIndexedAt"] if primary else ("" if all_bindings else (row["last_indexed_at"] or "")),
                "bindings": bindings,
                "createdAt": row["created_at"], "updatedAt": row["updated_at"],
            }
            if legacy_index is not None:
                item["index"] = legacy_index
            result.append(item)
        return result

    def _repository_views(self, project_id, business_unit_id=None):
        views = []
        for repository in self.code_repositories_list(project_id):
            bindings = [
                b for b in (repository.get("bindings") or [])
                if b.get("projectId") == project_id and (not business_unit_id or b.get("businessUnitId") == business_unit_id)
            ]
            for binding in bindings:
                view = {
                    **repository, "projectId": project_id, "businessUnitId": binding["businessUnitId"],
                    "businessUnitIds": [binding["businessUnitId"]], "branch": binding["branch"],
                    "lastIndexedAt": binding.get("lastIndexedAt", ""), "bindings": [binding],
                }
                view.pop("index", None)
                if binding.get("index") is not None:
                    view["index"] = binding["index"]
                views.append(view)
        return views

    def _resolve_repository_bindings(self, project_id, input):
        input = input or {}
        requested = []
        if isinstance(input.get("bindings"), list) and input.get("bindings"):
            for raw in input.get("bindings"):
                if not isinstance(raw, dict):
                    continue
                requested.append({
                    "projectId": str(raw.get("projectId") or "").strip(),
                    "businessUnitId": str(raw.get("businessUnitId") or "").strip(),
                    "branch": str(raw.get("branch") or "").strip(),
                })
        else:
            unit_ids = input.get("businessUnitIds")
            if unit_ids is None:
                unit_ids = [input.get("businessUnitId")] if input.get("businessUnitId") else []
            for raw_unit in unit_ids or []:
                requested.append({
                    "projectId": str(project_id or "").strip(),
                    "businessUnitId": str(raw_unit or "").strip(),
                    "branch": str(input.get("branch") or "").strip(),
                })
        result = []
        seen = set()
        for binding in requested:
            project_value = binding["projectId"]
            unit_id = binding["businessUnitId"]
            branch = binding["branch"]
            if not project_value:
                raise ValueError("请选择项目")
            if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_value,)).fetchone():
                raise ValueError("项目不存在")
            if not unit_id:
                raise ValueError("请选择业务单元")
            if not self.db.execute("SELECT id FROM business_units WHERE id = ? AND project_id = ?", (unit_id, project_value)).fetchone():
                raise ValueError("业务单元不存在")
            if not branch:
                raise ValueError("请为每个业务单元选择分支")
            key = (project_value, unit_id)
            if key in seen:
                continue
            seen.add(key)
            result.append(binding)
        if not result:
            raise ValueError("请至少选择一个项目与业务单元，并配置对应分支")
        return result

    def _replace_repository_bindings(self, repository_id, bindings):
        now = iso_now()
        previous = {}
        for row in self.db.execute(
            "SELECT project_id, business_unit_id, created_at FROM code_repository_bindings WHERE repository_id = ?",
            (repository_id,),
        ).fetchall():
            previous[(row["project_id"], row["business_unit_id"])] = row["created_at"]
        self.db.execute("DELETE FROM code_repository_bindings WHERE repository_id = ?", (repository_id,))
        for binding in bindings:
            created_at = previous.get((binding["projectId"], binding["businessUnitId"])) or now
            self.db.execute(
                "INSERT INTO code_repository_bindings (repository_id, project_id, business_unit_id, branch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                (repository_id, binding["projectId"], binding["businessUnitId"], binding["branch"], created_at, now),
            )
        first = bindings[0]
        self.db.execute(
            "UPDATE code_repositories SET project_id = ?, business_unit_id = ?, branch = ? WHERE id = ?",
            (first["projectId"], first["businessUnitId"], first["branch"], repository_id),
        )
        active_branches = list(dict.fromkeys(binding["branch"] for binding in bindings))
        if active_branches:
            placeholders = ",".join("?" for _ in active_branches)
            self.db.execute(
                f"DELETE FROM code_repository_branches WHERE repository_id = ? AND branch NOT IN ({placeholders})",
                (repository_id, *active_branches),
            )
        else:
            self.db.execute("DELETE FROM code_repository_branches WHERE repository_id = ?", (repository_id,))
        self.db.execute(
            "DELETE FROM code_repository_indexes WHERE repository_id = ? AND commit_sha <> '' "
            "AND commit_sha NOT IN (SELECT commit_sha FROM code_repository_branches WHERE repository_id = ? AND commit_sha <> '')",
            (repository_id, repository_id),
        )

    def create_code_repository(self, project_id, input):
        input = input or {}
        source_type = "remote" if input.get("sourceType") == "remote" else "local"
        remote_url = str(input.get("remoteUrl") or "").strip()
        repository_path = str(input.get("path") or "").strip()
        repository_id = _js_id("repo")
        if source_type == "local" and not repository_path:
            raise ValueError("本地代码库路径不能为空")
        if source_type == "remote":
            if not remote_url:
                raise ValueError("在线代码库地址不能为空")
            if not re.match(r"^(https?://|ssh://|git@|file://)", remote_url, flags=re.I):
                raise ValueError("在线代码库地址格式不支持")
            if not repository_path:
                repository_path = str(pathlib.Path(self._workspace_path) / ".workbench" / "code-repositories" / repository_id)
        bindings = self._resolve_repository_bindings(project_id, input)
        remote_name = ""
        if source_type == "remote":
            parts = [part for part in re.split(r"[\\/]", remote_url) if part]
            remote_name = re.sub(r"\.git$", "", parts[-1], flags=re.I) if parts else ""
        name = str(input.get("name") or "").strip() or remote_name or pathlib.Path(repository_path).name or "代码库"
        now = iso_now()
        first = bindings[0]
        try:
            self.db.execute(
                "INSERT INTO code_repositories (id, project_id, name, path, source_type, remote_url, business_unit_id, "
                "module, branch, description, enabled, index_json, last_indexed_at, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '', ?, ?)",
                (repository_id, first["projectId"], name, repository_path, source_type, remote_url, first["businessUnitId"],
                 str(input.get("module") or "").strip(), first["branch"], str(input.get("description") or "").strip(),
                 0 if input.get("enabled") is False else 1, now, now),
            )
            self._replace_repository_bindings(repository_id, bindings)
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        return next(item for item in self.code_repositories_list() if item["id"] == repository_id)

    def update_code_repository(self, repository_id, input, project_id=None):
        input = input or {}
        row = self.db.execute("SELECT * FROM code_repositories WHERE id = ?", (repository_id,)).fetchone()
        if not row:
            raise ValueError("代码库不存在")
        source_type = ("remote" if row["source_type"] == "remote" else "local") if input.get("sourceType") is None else (
            "remote" if input.get("sourceType") == "remote" else "local"
        )
        remote_url = str(row["remote_url"] or "") if input.get("remoteUrl") is None else str(input.get("remoteUrl") or "").strip()
        repository_path = str(row["path"] or "") if input.get("path") is None else str(input.get("path") or "").strip()
        if source_type == "remote" and input.get("path") is None and (row["source_type"] != "remote" or not repository_path):
            repository_path = str(pathlib.Path(self._workspace_path) / ".workbench" / "code-repositories" / repository_id)
        if not repository_path:
            raise ValueError("代码库路径不能为空")
        if source_type == "remote" and not remote_url:
            raise ValueError("在线代码库地址不能为空")
        current = next((item for item in self.code_repositories_list() if item["id"] == repository_id), None)
        existing_bindings = [
            {"projectId": b["projectId"], "businessUnitId": b["businessUnitId"], "branch": b["branch"]}
            for b in ((current or {}).get("bindings") or [])
        ]
        next_bindings = None
        if isinstance(input.get("bindings"), list) and input.get("bindings"):
            next_bindings = self._resolve_repository_bindings(project_id or row["project_id"], input)
        elif input.get("businessUnitIds") is not None or input.get("businessUnitId") is not None:
            target_project = project_id or row["project_id"]
            base = [b for b in existing_bindings if b["projectId"] != target_project]
            next_bindings = self._resolve_repository_bindings(target_project, {**input, "bindings": None}) + base
        elif input.get("branch") is not None:
            branch = str(input.get("branch") or "").strip()
            if not branch:
                raise ValueError("分支不能为空")
            if existing_bindings:
                next_bindings = [{**b, "branch": branch} for b in existing_bindings]
        name = row["name"] if input.get("name") is None else (str(input.get("name") or "").strip() or row["name"])
        module = row["module"] or "" if input.get("module") is None else str(input.get("module") or "").strip()
        description = row["description"] if input.get("description") is None else str(input.get("description") or "").strip()
        enabled = row["enabled"] if input.get("enabled") is None else (1 if input.get("enabled") else 0)
        now = iso_now()
        try:
            self.db.execute(
                "UPDATE code_repositories SET name = ?, path = ?, source_type = ?, remote_url = ?, module = ?, description = ?, enabled = ?, updated_at = ? WHERE id = ?",
                (name, repository_path, source_type, remote_url, module, description, enabled, now, repository_id),
            )
            if next_bindings:
                self._replace_repository_bindings(repository_id, next_bindings)
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        return next(item for item in self.code_repositories_list() if item["id"] == repository_id)

    def remove_code_repository(self, repository_id):
        if not self.db.execute("SELECT id FROM code_repositories WHERE id = ?", (repository_id,)).fetchone():
            raise ValueError("代码库不存在")
        try:
            self.db.execute("DELETE FROM code_repository_bindings WHERE repository_id = ?", (repository_id,))
            self.db.execute("DELETE FROM code_repository_branches WHERE repository_id = ?", (repository_id,))
            self.db.execute("DELETE FROM code_repository_indexes WHERE repository_id = ?", (repository_id,))
            self.db.execute("DELETE FROM code_repository_units WHERE repository_id = ?", (repository_id,))
            self.db.execute("DELETE FROM code_repositories WHERE id = ?", (repository_id,))
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        try:
            import shutil
            cache_root = pathlib.Path(self._workspace_path) / ".workbench" / "code-repositories" / repository_id
            if cache_root.exists():
                shutil.rmtree(cache_root, ignore_errors=True)
        except Exception:
            pass

    def record_code_repository_branch(self, repository_id, branch, commit_sha):
        branch = str(branch or "").strip()
        if not branch:
            return
        now = iso_now()
        self.db.execute(
            "INSERT INTO code_repository_branches (repository_id, branch, commit_sha, fetched_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(repository_id, branch) DO UPDATE SET commit_sha = excluded.commit_sha, fetched_at = excluded.fetched_at",
            (repository_id, branch, str(commit_sha or ""), now),
        )

    def save_code_repository_index(self, repository_id, index, branch=None, commit_sha=None):
        row = self.db.execute("SELECT * FROM code_repositories WHERE id = ?", (repository_id,)).fetchone()
        if not row:
            raise ValueError("代码库不存在")
        now = iso_now()
        if commit_sha:
            self.db.execute(
                "INSERT INTO code_repository_indexes (repository_id, commit_sha, branch, index_json, indexed_at) VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT(repository_id, commit_sha) DO UPDATE SET branch = excluded.branch, index_json = excluded.index_json, indexed_at = excluded.indexed_at",
                (repository_id, str(commit_sha), str(branch or "").strip(), _json_compact(index or {}), now),
            )
            if branch:
                self.record_code_repository_branch(repository_id, branch, commit_sha)
        self.db.execute(
            "UPDATE code_repositories SET index_json = ?, last_indexed_at = ?, updated_at = ? WHERE id = ?",
            (_json_compact(index or {}), now, now, repository_id),
        )
        self.db.commit()
        return next(item for item in self.code_repositories_list() if item["id"] == repository_id)

    def repository_update_preview(self, repository_id):
        import code_index
        repository = next((item for item in self.code_repositories_list() if item["id"] == repository_id), None)
        if not repository:
            raise ValueError("代码库不存在")
        cache_path = str(pathlib.Path(self._workspace_path) / ".workbench" / "code-repositories" / repository_id)
        branches = []
        seen_branches = set()
        for binding in repository.get("bindings") or []:
            branch = binding.get("branch") or ""
            if branch in seen_branches:
                continue
            seen_branches.add(branch)
            branches.append(branch)
        units_by_id = {}
        for binding in repository.get("bindings") or []:
            project_units = self.business_units_list(binding.get("projectId") or repository.get("projectId") or "")
            unit = next((item for item in project_units if item["id"] == binding.get("businessUnitId")), None)
            units_by_id[binding.get("businessUnitId")] = unit["name"] if unit else "未知业务单元"
        unit_name = "、".join(dict.fromkeys(units_by_id.values())) or "未关联业务单元"
        prepared = []
        changes = []
        has_existing = False
        for branch in branches:
            synced = code_index.sync_code_repository(repository, cache_path, branch or None)
            index = code_index.scan_code_repository(synced["path"])
            synced_branch = synced.get("branch") or branch
            before_binding = next((b for b in repository.get("bindings") or [] if b.get("branch") == synced_branch), None)
            before_index = before_binding.get("index") if before_binding else None
            before_repo = {**repository, "branch": synced_branch, "businessUnitIds": [before_binding.get("businessUnitId")] if before_binding else [], "bindings": []}
            before_repo.pop("index", None)
            if before_index is not None:
                before_repo["index"] = before_index
            next_repo = {**repository, "branch": synced_branch, "index": index, "bindings": []}
            branch_changes = code_index.diff_repository_memory(
                code_index.repository_memory_parts(before_repo, unit_name),
                code_index.repository_memory_parts(next_repo, unit_name),
            )
            if before_index is not None:
                has_existing = True
            for change in branch_changes:
                changes.append({**change, "label": f"{branch}: {change.get('label', '')}" if len(branches) > 1 else change.get("label", "")})
            prepared.append({"branch": synced_branch, "commit": synced.get("commit") or "", "index": index})
        pending = getattr(self, "_pending_repository_updates", None)
        if pending is None:
            pending = self._pending_repository_updates = {}
        pending[repository_id] = {"branches": prepared}
        return {
            "repositoryId": repository_id, "repositoryName": repository["name"], "unitName": unit_name,
            "branch": "、".join(branches), "branches": [
                {"projectId": binding.get("projectId"), "businessUnitId": binding.get("businessUnitId"),
                 "unitName": units_by_id.get(binding.get("businessUnitId"), ""), "branch": binding.get("branch"),
                 "commit": (next((p["commit"] for p in prepared if p["branch"] == binding.get("branch")), ""))}
                for binding in repository.get("bindings") or []
            ],
            "hasExistingMemory": has_existing, "changed": has_existing and len(changes) > 0, "changes": changes,
        }

    def repository_apply_update(self, repository_id):
        import code_index
        row = self.db.execute("SELECT project_id FROM code_repositories WHERE id = ?", (repository_id,)).fetchone()
        if not row:
            raise ValueError("代码库不存在")
        repository = next(item for item in self.code_repositories_list() if item["id"] == repository_id)
        pending_map = getattr(self, "_pending_repository_updates", None)
        if pending_map is None:
            pending_map = self._pending_repository_updates = {}
        pending = pending_map.get(repository_id)
        if not pending:
            cache_path = str(pathlib.Path(self._workspace_path) / ".workbench" / "code-repositories" / repository_id)
            prepared = []
            seen = set()
            for binding in repository.get("bindings") or []:
                branch = binding.get("branch") or ""
                if branch in seen:
                    continue
                seen.add(branch)
                synced = code_index.sync_code_repository(repository, cache_path, branch or None)
                prepared.append({"branch": synced.get("branch") or branch, "commit": synced.get("commit") or "", "index": code_index.scan_code_repository(synced["path"])})
            pending = {"branches": prepared}
        saved = None
        for item in pending.get("branches") or []:
            saved = self.save_code_repository_index(repository_id, item.get("index") or {}, branch=item.get("branch"), commit_sha=item.get("commit"))
        pending_map.pop(repository_id, None)
        return {"repositoryId": repository_id, "repository": saved, "repositories": self.code_repositories_list(row["project_id"])}

    def repository_discard_update(self, repository_id):
        pending_map = getattr(self, "_pending_repository_updates", None)
        if pending_map is not None:
            pending_map.pop(repository_id, None)
        return True

    def refresh_code_understanding_document(self, project_id):
        project = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not project:
            return None
        repositories = [item for item in self._repository_views(project_id) if item.get("enabled")]
        units = self.business_units_list(project_id)
        lines = [
            "# 代码库理解报告", "", f"项目：{project['name']}",
            f"生成时间：{datetime.datetime.now().strftime('%Y/%m/%d %H:%M:%S')}", "",
        ]
        if not repositories:
            lines.append("当前项目还没有启用的代码库。")
        for repo in repositories:
            index = repo.get("index")
            unit_ids = repo.get("businessUnitIds") or []
            unit_name = "、".join(next((unit.get("name", "") or "未知业务单元" for unit in units if unit.get("id") == unit_id), "未知业务单元") for unit_id in unit_ids) if unit_ids else "全项目"
            section = [
                f"## {repo['name']}",
                f"- 来源：{'在线 Git（' + (repo.get('remoteUrl') or '') + '）' if repo.get('sourceType') == 'remote' else '本地目录（' + (repo.get('path') or '') + '）'}",
                f"- 模块 / 用途：{repo.get('module') or '未标注'}", f"- 业务单元：{unit_name}",
                f"- 分支：{repo.get('branch') or '默认分支'}", f"- 索引时间：{repo.get('lastIndexedAt') or '尚未索引'}", "",
            ]
            if not index:
                section.extend(["尚未解析代码索引。", ""])
                lines.append("\n".join(section))
                continue
            architecture = index.get("architecture") or []
            constraints = index.get("frontendConstraints") or []
            flows = index.get("coreFlows") or []
            routes = "、".join((index.get("routes") or [])[:40]) or "暂无"
            components = "、".join((index.get("components") or [])[:40]) or "暂无"
            apis = "、".join((index.get("apis") or [])[:40]) or "暂无"
            tables = "、".join((index.get("tables") or [])[:40]) or "暂无"
            section.extend([
                "### 核心设计",
                *([f"- {item}" for item in architecture] if architecture else [f"- 框架：{index.get('framework') or '未知'}", f"- 文件数：{index.get('fileCount', 0)}"]),
                "", "### 前端约束", *([f"- {item}" for item in constraints] if constraints else ["- 暂无前端约束信息"]),
                "", "### 核心流程", *([f"- {item}" for item in flows] if flows else ["- 暂无核心链路信息"]),
                "", "### 路由与组件", f"- 路由：{routes}", f"- 页面/组件：{components}",
                "", "### 接口与数据模型", f"- 接口：{apis}", f"- 数据表/模型：{tables}", "",
            ])
            if index.get("readme"):
                section.extend(["### README 摘录", index["readme"][:1200], ""])
            lines.append("\n".join(section)[:4200])
            lines.append("")
        content = "\n".join(lines)[:80000]
        title = f"代码库理解 · {project['name']}"
        existing = next((doc for doc in self.documents_list(project_id) if doc.get("title") == title and doc.get("type") == "代码"), None)
        if existing:
            self.update_document(existing["id"], {"content": content, "status": "已启用"})
            return {"id": existing["id"], "title": title}
        created = self.create_document(project_id, {"title": title, "type": "代码", "content": content, "status": "已启用"})
        return {"id": created["id"], "title": title}

    def _code_load_snapshot(self):
        job = getattr(self, "_code_load_job", None)
        if not job:
            return {
                "running": False, "currentRepositoryId": "", "queuedRepositoryIds": [],
                "completedRepositoryIds": [], "total": 0, "error": "", "message": "", "startedAt": "", "finishedAt": "",
            }
        return {**job, "queuedRepositoryIds": list(job.get("queuedRepositoryIds") or []), "completedRepositoryIds": list(job.get("completedRepositoryIds") or [])}

    def code_load_status(self):
        return self._code_load_snapshot()

    def code_load_start(self, project_id, repository_ids=None):
        import code_index
        all_repositories = self.code_repositories_list(project_id)
        requested = list(repository_ids or []) if repository_ids else [
            item["id"] for item in all_repositories
            if item.get("enabled") and any(not binding.get("index") for binding in item.get("bindings") or [])
        ]
        valid = []
        for repository_id in requested:
            if repository_id and repository_id not in valid and any(item["id"] == repository_id and item.get("enabled") for item in all_repositories):
                valid.append(repository_id)
        job = {
            "running": bool(valid), "currentRepositoryId": "", "queuedRepositoryIds": list(valid),
            "completedRepositoryIds": [], "total": len(valid), "error": "", "message": "正在后台加载代码记忆" if valid else "",
            "startedAt": iso_now(), "finishedAt": "",
        }
        self._code_load_job = job
        for index, repository_id in enumerate(valid):
            job["currentRepositoryId"] = repository_id
            job["queuedRepositoryIds"] = list(valid[index + 1:])
            try:
                repositories = self.code_repositories_list(project_id)
                repository = next((item for item in repositories if item["id"] == repository_id), None)
                if not repository:
                    raise ValueError("代码库不存在或当前项目已切换")
                cache_path = str(pathlib.Path(self._workspace_path) / ".workbench" / "code-repositories" / repository_id)
                branches = []
                for binding in repository.get("bindings") or []:
                    branch = binding.get("branch") or ""
                    if branch not in branches:
                        branches.append(branch)
                for branch in branches:
                    synced = code_index.sync_code_repository(repository, cache_path, branch or None)
                    summary = code_index.scan_code_repository(synced["path"])
                    self.save_code_repository_index(
                        repository_id, summary, branch=synced.get("branch") or branch,
                        commit_sha=synced.get("commit") or "",
                    )
                try:
                    self.refresh_project_memory(project_id)
                    for version in self.versions_list(project_id):
                        self.refresh_version_memory(project_id, version["id"])
                    self.refresh_code_understanding_document(project_id)
                except Exception:
                    pass
            except Exception as error:
                message = f"{repository_id}: {error}"
                job["error"] = f"{job['error']}；{message}" if job["error"] else message
            finally:
                job["completedRepositoryIds"].append(repository_id)
                job["queuedRepositoryIds"] = list(valid[index + 1:])
        job.update({
            "running": False, "currentRepositoryId": "", "queuedRepositoryIds": [], "finishedAt": iso_now(),
            "message": "部分代码记忆加载失败" if job["error"] else "代码记忆已在后台加载完成",
        })
        return self._code_load_snapshot()

    # ---- portable project bundle -----------------------------------------

    def export_project(self, project_id):
        project = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not project:
            raise ValueError("项目不存在")
        def rows(sql, *params):
            return [dict(row) for row in self.db.execute(sql, params).fetchall()]
        bundle = {
            "schemaVersion": 1, "exportedAt": iso_now(), "project": dict(project),
            "businessUnits": rows("SELECT * FROM business_units WHERE project_id = ? ORDER BY rowid", project_id),
            "versions": rows("SELECT * FROM versions WHERE project_id = ? ORDER BY rowid", project_id),
            "requirements": rows("SELECT * FROM requirements WHERE project_id = ? ORDER BY rowid", project_id),
            "requirementPoints": rows(
                "SELECT * FROM requirement_points WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?) ORDER BY rowid", project_id),
            "requirementHistory": rows(
                "SELECT * FROM requirement_history WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?) ORDER BY rowid", project_id),
            "requirementDocuments": rows(
                "SELECT * FROM requirement_documents WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?) ORDER BY rowid", project_id),
            "documentFolders": rows("SELECT * FROM document_folders WHERE project_id = ? ORDER BY rowid", project_id),
            "documents": rows("SELECT * FROM documents WHERE project_id = ? ORDER BY rowid", project_id),
            "prdDocuments": rows("SELECT * FROM prd_documents WHERE project_id = ? ORDER BY rowid", project_id),
            "boardCards": rows("SELECT * FROM board_cards WHERE project_id = ? ORDER BY rowid", project_id),
            "codeRepositories": rows(
                "SELECT cr.* FROM code_repositories cr WHERE cr.id IN (SELECT DISTINCT b.repository_id FROM code_repository_bindings b WHERE b.project_id = ?) ORDER BY cr.rowid",
                project_id),
            "codeRepositoryUnits": rows(
                "SELECT b.repository_id, b.business_unit_id FROM code_repository_bindings b WHERE b.project_id = ? ORDER BY b.rowid", project_id),
            "codeRepositoryBindings": rows(
                "SELECT repository_id, project_id, business_unit_id, branch, created_at, updated_at FROM code_repository_bindings WHERE project_id = ? ORDER BY rowid",
                project_id),
            "codeRepositoryBranches": rows(
                "SELECT br.repository_id, br.branch, br.commit_sha, br.fetched_at FROM code_repository_branches br "
                "WHERE br.repository_id IN (SELECT DISTINCT b.repository_id FROM code_repository_bindings b WHERE b.project_id = ?) ORDER BY br.rowid",
                project_id),
            "codeRepositoryIndexes": rows(
                "SELECT ix.repository_id, ix.commit_sha, ix.branch, ix.index_json, ix.indexed_at FROM code_repository_indexes ix "
                "WHERE ix.repository_id IN (SELECT DISTINCT b.repository_id FROM code_repository_bindings b WHERE b.project_id = ?) ORDER BY ix.rowid",
                project_id),
            "skills": rows("SELECT * FROM skills WHERE project_id = ? ORDER BY rowid", project_id),
            "workflows": rows("SELECT * FROM workflows WHERE project_id = ? ORDER BY rowid", project_id),
            "mcpServers": [{**row, "env_json": "{}"} for row in rows(
                "SELECT * FROM mcp_servers WHERE project_id = ? ORDER BY rowid", project_id)],
        }
        return json.dumps(bundle, ensure_ascii=False, indent=2)

    def import_project(self, serialized):
        try:
            data = json.loads(serialized)
        except Exception:
            raise ValueError("项目文件不是有效的 JSON")
        if not isinstance(data, dict) or data.get("schemaVersion") != 1 or not isinstance(data.get("project"), dict):
            raise ValueError("不支持的项目导入格式")
        source = data["project"]
        created = self.create_project({
            "name": f"{source.get('name', '')}（导入）", "shortName": source.get("short_name"),
            "summary": source.get("summary"), "stage": source.get("stage"), "color": source.get("color"),
        })
        project_id = created["id"]
        def items(key):
            value = data.get(key)
            return value if isinstance(value, list) else []
        def normalize_release(status, release):
            release_value = str(release or "").strip()
            if release_value and release_value != "未上线":
                return release_value
            if status in ("已上线", "开发中", "未上线"):
                return status
            return "已上线" if status == "已归档" else (release_value or "未上线")
        imported_now = iso_now()
        try:
            for table, clause, params in [
                ("requirement_history", "requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)", (project_id,)),
                ("requirement_points", "requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)", (project_id,)),
                ("requirement_documents", "requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)", (project_id,)),
                ("document_versions", "project_id = ?", (project_id,)), ("prd_revisions", "project_id = ?", (project_id,)),
                ("prd_documents", "project_id = ?", (project_id,)), ("documents", "project_id = ?", (project_id,)),
                ("document_folders", "project_id = ?", (project_id,)), ("requirements", "project_id = ?", (project_id,)),
                ("board_cards", "project_id = ?", (project_id,)), ("capability_versions", "project_id = ?", (project_id,)),
                ("mcp_servers", "project_id = ?", (project_id,)), ("workflows", "project_id = ?", (project_id,)),
                ("skills", "project_id = ?", (project_id,)), ("business_units", "project_id = ?", (project_id,)),
                ("versions", "project_id = ?", (project_id,)),
            ]:
                self.db.execute(f"DELETE FROM {table} WHERE {clause}", params)
            unit_map = {}
            for row in items("businessUnits"):
                new_id = _js_id("bu"); unit_map[row.get("id")] = new_id
                self.db.execute(
                    "INSERT INTO business_units (id, project_id, name, description, owner, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (new_id, project_id, row.get("name", ""), row.get("description", ""), row.get("owner", ""), row.get("status", ""), row.get("created_at", imported_now)))
            version_map = {}
            for row in items("versions"):
                new_id = _js_id("version"); version_map[row.get("id")] = new_id
                release = normalize_release(row.get("status"), row.get("release_status"))
                self.db.execute(
                    "INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, status, release_status, prototype_html, prototype_meta_json, prototype_generated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (new_id, project_id, unit_map.get(row.get("business_unit_id")), row.get("label", ""), row.get("date", ""),
                     row.get("summary", ""), release, release, row.get("prototype_html") or "", row.get("prototype_meta_json") or "{}",
                     row.get("prototype_generated_at") or "", row.get("created_at", imported_now), row.get("updated_at", imported_now)))
            self.db.execute(
                "UPDATE projects SET short_name = ?, summary = ?, stage = ?, progress = ?, color = ?, current_version_id = ?, updated_at = ? WHERE id = ?",
                (source.get("short_name", ""), source.get("summary", ""), source.get("stage", ""), source.get("progress", 0),
                 source.get("color", ""), version_map.get(source.get("current_version_id")), imported_now, project_id))
            repo_map, repo_rows = {}, items("codeRepositories")
            for row in repo_rows:
                if not isinstance(row, dict) or not isinstance(row.get("id"), str): continue
                new_id = _js_id("repo"); repo_map[row["id"]] = new_id
                self.db.execute(
                    "INSERT INTO code_repositories (id, project_id, name, path, source_type, remote_url, business_unit_id, module, branch, description, enabled, index_json, last_indexed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (new_id, project_id, str(row.get("name") or "代码库"), str(row.get("path") or ""),
                     "remote" if row.get("source_type") == "remote" else "local", str(row.get("remote_url") or ""),
                     unit_map.get(row.get("business_unit_id")) if row.get("business_unit_id") else None, str(row.get("module") or ""),
                     str(row.get("branch") or ""), str(row.get("description") or ""), 0 if row.get("enabled") == 0 else 1,
                     row.get("index_json") if isinstance(row.get("index_json"), str) and row.get("index_json") else "{}",
                     str(row.get("last_indexed_at") or ""), str(row.get("created_at") or imported_now), str(row.get("updated_at") or imported_now)))
            bindings_by_repository = {}
            def add_binding(repo_id, unit_id, branch):
                current = bindings_by_repository.setdefault(repo_id, [])
                if any(item["projectId"] == project_id and item["businessUnitId"] == unit_id for item in current):
                    return
                current.append({"projectId": project_id, "businessUnitId": unit_id, "branch": branch})
            for binding in items("codeRepositoryBindings"):
                repo_id = repo_map.get(binding.get("repository_id"))
                unit_id = unit_map.get(binding.get("business_unit_id"))
                if repo_id and unit_id:
                    add_binding(repo_id, unit_id, str(binding.get("branch") or "").strip())
            legacy_units = items("codeRepositoryUnits")
            for row in repo_rows:
                if not isinstance(row, dict):
                    continue
                repo_id = repo_map.get(row.get("id"))
                if not repo_id:
                    continue
                legacy_unit_ids = [
                    unit_map.get(binding.get("business_unit_id"))
                    for binding in legacy_units if binding.get("repository_id") == row.get("id")
                ]
                legacy_unit_ids = [unit_id for unit_id in legacy_unit_ids if unit_id]
                if not legacy_unit_ids and row.get("business_unit_id") in unit_map:
                    legacy_unit_ids = [unit_map.get(row.get("business_unit_id"))]
                if not legacy_unit_ids:
                    legacy_unit_ids = list(unit_map.values())
                for unit_id in legacy_unit_ids:
                    add_binding(repo_id, unit_id, str(row.get("branch") or "").strip())
            for repo_id, repo_bindings in bindings_by_repository.items():
                if repo_bindings:
                    self._replace_repository_bindings(repo_id, repo_bindings)
            for row in items("codeRepositoryBranches"):
                repo_id = repo_map.get(row.get("repository_id"))
                if repo_id and row.get("branch"):
                    self.record_code_repository_branch(repo_id, str(row.get("branch")), str(row.get("commit_sha") or ""))
            for row in items("codeRepositoryIndexes"):
                repo_id = repo_map.get(row.get("repository_id"))
                if not repo_id or not row.get("commit_sha"):
                    continue
                self.db.execute(
                    "INSERT OR REPLACE INTO code_repository_indexes (repository_id, commit_sha, branch, index_json, indexed_at) VALUES (?, ?, ?, ?, ?)",
                    (repo_id, str(row.get("commit_sha")), str(row.get("branch") or ""),
                     row.get("index_json") if isinstance(row.get("index_json"), str) and row.get("index_json") else "{}",
                     str(row.get("indexed_at") or imported_now)))
            req_map = {}
            for row in items("requirements"):
                new_id = _js_id("req"); req_map[row.get("id")] = new_id
                self.db.execute(
                    "INSERT INTO requirements (id, requirement_no, project_id, title, summary, version_label, priority, refine_status, delivery_status, version_id, business_unit_id, design_status, design_flow, design_note, prototype_draft, prototype_pages_json, effort_hours, actual_hours, due_date, delivery_note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (new_id, str(row.get("requirement_no") or "").strip().upper(), project_id, row.get("title", ""), row.get("summary", ""),
                     row.get("version_label", ""), row.get("priority", "P1"), row.get("refine_status", ""), row.get("delivery_status", ""),
                     version_map.get(row.get("version_id")), unit_map.get(row.get("business_unit_id")), row.get("design_status") or "待确认",
                     row.get("design_flow") or "", row.get("design_note") or "", row.get("prototype_draft") or "",
                     row.get("prototype_pages_json") or "[]", row.get("effort_hours") or 0, row.get("actual_hours") or 0,
                     row.get("due_date") or "", row.get("delivery_note") or "", row.get("created_at", imported_now), row.get("updated_at", imported_now)))
            for row in items("requirementPoints"):
                requirement_id = req_map.get(row.get("requirement_id"))
                if not requirement_id: continue
                raw_version = row.get("version_id")
                point_version = "unscheduled" if raw_version == "unscheduled" else version_map.get(raw_version)
                self.db.execute(
                    "INSERT INTO requirement_points (id, requirement_id, title, detail, status, position, version_id, version_history_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (_js_id("point"), requirement_id, row.get("title", ""), row.get("detail", ""), row.get("status", ""),
                     row.get("position", 0), point_version, row.get("version_history_json") or "[]", row.get("created_at") or imported_now))
            for row in items("requirementHistory"):
                requirement_id = req_map.get(row.get("requirement_id"))
                if requirement_id:
                    self.db.execute("INSERT INTO requirement_history (id, requirement_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?)",
                                    (_js_id("rh"), requirement_id, row.get("kind", ""), row.get("content", ""), row.get("created_at") or imported_now))
            folder_map = {}
            for row in items("documentFolders"):
                new_id = _js_id("folder"); folder_map[row.get("id")] = new_id
                self.db.execute("INSERT INTO document_folders (id, project_id, parent_id, name, position, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)",
                                (new_id, project_id, row.get("name", ""), row.get("position") or 0, row.get("created_at", imported_now), row.get("updated_at", imported_now)))
            for row in items("documentFolders"):
                folder_id = folder_map.get(row.get("id"))
                if folder_id: self.db.execute("UPDATE document_folders SET parent_id = ? WHERE id = ?", (folder_map.get(row.get("parent_id")) if row.get("parent_id") else None, folder_id))
            doc_map = {}
            for row in items("documents"):
                new_id = _js_id("doc"); doc_map[row.get("id")] = new_id
                self.db.execute(
                    "INSERT INTO documents (id, project_id, title, type, status, updated_at, size, content, folder_id, enabled, file_path, mime_type, business_unit_id, version_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (new_id, project_id, row.get("title", ""), row.get("type", ""), row.get("status", ""), row.get("updated_at", ""),
                     row.get("size", ""), row.get("content", ""), folder_map.get(row.get("folder_id")) if row.get("folder_id") else None,
                     row.get("enabled", 0), None, row.get("mime_type") if row.get("file_path") else None,
                     unit_map.get(row.get("business_unit_id")), version_map.get(row.get("version_id")), row.get("created_at", imported_now)))
            for row in items("requirementDocuments"):
                requirement_id, document_id = req_map.get(row.get("requirement_id")), doc_map.get(row.get("document_id"))
                if requirement_id and document_id:
                    self.db.execute(
                        "INSERT INTO requirement_documents (requirement_id, document_id, created_at) VALUES (?, ?, ?)",
                        (requirement_id, document_id, row.get("created_at") or imported_now),
                    )
            for row in items("prdDocuments"):
                version_id = version_map.get(row.get("version_id"))
                if version_id:
                    self.db.execute("INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                                    (_js_id("prd"), project_id, version_id, row.get("title", ""), row.get("version", ""), row.get("updated_at", ""), row.get("sections_json", "[]"), row.get("created_at", imported_now)))
            for row in items("boardCards"):
                self.db.execute("INSERT INTO board_cards (id, project_id, column_id, title, tag, owner, note, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                                (_js_id("bc"), project_id, row.get("column_id", ""), row.get("title", ""), row.get("tag", ""), row.get("owner", ""), row.get("note", ""), row.get("position", 0)))
            for row in items("skills"):
                self.db.execute("INSERT INTO skills (id, project_id, name, description, instructions, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                                (_js_id("skill"), project_id, str(row.get("name") or ""), str(row.get("description") or ""), str(row.get("instructions") or ""), 0 if row.get("enabled") == 0 else 1, str(row.get("created_at") or imported_now), str(row.get("updated_at") or imported_now)))
            for row in items("workflows"):
                self.db.execute("INSERT INTO workflows (id, project_id, name, description, steps_json, enabled, trigger_type, trigger_time, last_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                (_js_id("workflow"), project_id, str(row.get("name") or ""), str(row.get("description") or ""), str(row.get("steps_json") or "[]"), 0 if row.get("enabled") == 0 else 1, str(row.get("trigger_type") or "manual"), str(row.get("trigger_time") or ""), str(row.get("last_run_at") or ""), str(row.get("created_at") or imported_now), str(row.get("updated_at") or imported_now)))
            for row in items("mcpServers"):
                self.db.execute("INSERT INTO mcp_servers (id, project_id, name, transport, command, args_json, env_json, allowed_tools_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?)",
                                (_js_id("mcp"), project_id, str(row.get("name") or ""), str(row.get("transport") or "stdio"), str(row.get("command") or ""), str(row.get("args_json") or "[]"), str(row.get("allowed_tools_json") or "[]"), 0 if row.get("enabled") == 0 else 1, str(row.get("created_at") or imported_now), str(row.get("updated_at") or imported_now)))
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        row = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        return self._project_summary(row)

    def delete_project(self, project_id):
        if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise ValueError("项目不存在")
        current_id = self._setting("current_project_id")
        try:
            for table, clause, params in [
                ("requirement_points", "requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)", (project_id,)),
                ("requirement_history", "requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)", (project_id,)),
                ("requirement_documents", "requirement_id IN (SELECT id FROM requirements WHERE project_id = ?) OR document_id IN (SELECT id FROM documents WHERE project_id = ?)", (project_id, project_id)),
                ("requirements", "project_id = ?", (project_id,)), ("prd_revisions", "project_id = ?", (project_id,)),
                ("prd_documents", "project_id = ?", (project_id,)), ("documents", "project_id = ?", (project_id,)),
                ("document_versions", "project_id = ?", (project_id,)), ("document_folders", "project_id = ?", (project_id,)),
                ("versions", "project_id = ?", (project_id,)), ("business_units", "project_id = ?", (project_id,)),
                ("memory_items", "project_id = ?", (project_id,)),
                ("memory_evolution_runs", "project_id = ?", (project_id,)), ("board_cards", "project_id = ?", (project_id,)),
                ("control_messages", "session_id IN (SELECT id FROM control_sessions WHERE project_id = ?)", (project_id,)),
                ("control_sessions", "project_id = ?", (project_id,)), ("sandbox_items", "project_id = ?", (project_id,)),
                ("flow_steps", "card_id IN (SELECT id FROM flow_cards WHERE project_id = ?)", (project_id,)),
                ("flow_cards", "project_id = ?", (project_id,)), ("skills", "project_id = ?", (project_id,)),
                ("workflows", "project_id = ?", (project_id,)), ("workflow_runs", "project_id = ?", (project_id,)),
                ("mcp_servers", "project_id = ?", (project_id,)), ("mcp_audit", "project_id = ?", (project_id,)),
                ("vault_entries", "project_id = ?", (project_id,)), ("vault_audit", "project_id = ?", (project_id,)),
                ("project_environments", "project_id = ?", (project_id,)), ("model_usage", "project_id = ?", (project_id,)),
                ("model_request_usage", "project_id = ?", (project_id,)), ("knowledge_chunks", "project_id = ?", (project_id,)),
                ("capability_versions", "project_id = ?", (project_id,)),
            ]:
                try:
                    self.db.execute(f"DELETE FROM {table} WHERE {clause}", params)
                except sqlite3.OperationalError:
                    pass
            self.db.execute("DELETE FROM code_repository_bindings WHERE project_id = ?", (project_id,))
            orphan_repositories = self.db.execute(
                "SELECT id FROM code_repositories WHERE NOT EXISTS (SELECT 1 FROM code_repository_bindings b WHERE b.repository_id = code_repositories.id)"
            ).fetchall()
            for repository in orphan_repositories:
                self.db.execute("DELETE FROM code_repository_branches WHERE repository_id = ?", (repository["id"],))
                self.db.execute("DELETE FROM code_repository_indexes WHERE repository_id = ?", (repository["id"],))
                self.db.execute("DELETE FROM code_repository_units WHERE repository_id = ?", (repository["id"],))
                self.db.execute("DELETE FROM code_repositories WHERE id = ?", (repository["id"],))
            for version in ("v1", "v2", "v3", "v4", "v5", "v6", "v7"):
                self.db.execute("DELETE FROM settings WHERE key = ?", (f"builtin_capabilities_{version}:{project_id}",))
            self.db.execute("DELETE FROM projects WHERE id = ?", (project_id,))
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        if current_id == project_id:
            next_row = self.db.execute("SELECT id FROM projects ORDER BY created_at ASC, rowid ASC LIMIT 1").fetchone()
            if next_row:
                self._set_setting("current_project_id", next_row["id"])
            else:
                self.db.execute("DELETE FROM settings WHERE key = ?", ("current_project_id",))
            self.db.commit()

    def global_search(self, query):
        keyword = str(query or "").strip()
        if not keyword:
            return []
        like = f"%{keyword}%"
        def snippet(text):
            clean = re.sub(r"\s+", " ", re.sub(r"[#*`>]", " ", str(text or ""))).strip()
            if not clean:
                return ""
            index = clean.lower().find(keyword.lower())
            if index < 0:
                return clean[:140] + "…" if len(clean) > 140 else clean
            start, end = max(0, index - 42), min(len(clean), index + len(keyword) + 72)
            return ("…" if start > 0 else "") + clean[start:end] + ("…" if end < len(clean) else "")
        hits = []
        for row in self.db.execute("SELECT id, name, summary FROM projects WHERE name LIKE ? OR short_name LIKE ? OR summary LIKE ? ORDER BY rowid DESC LIMIT 8", (like, like, like)).fetchall():
            hits.append({"id": row["id"], "type": "project", "title": row["name"], "subtitle": row["summary"] or "", "projectId": row["id"], "snippet": snippet(row["summary"])})
        for row in self.db.execute("SELECT r.id, r.title, r.summary, r.project_id, p.name AS project_name FROM requirements r JOIN projects p ON p.id = r.project_id WHERE r.title LIKE ? OR r.summary LIKE ? ORDER BY r.rowid DESC LIMIT 8", (like, like)).fetchall():
            hits.append({"id": row["id"], "type": "requirement", "title": row["title"], "subtitle": f"{row['project_name']} · {row['summary'] or ''}", "projectId": row["project_id"], "snippet": snippet(row["summary"])})
        for row in self.db.execute("SELECT d.id, d.title, d.type, d.content, d.project_id, p.name AS project_name FROM documents d JOIN projects p ON p.id = d.project_id WHERE d.title LIKE ? OR d.content LIKE ? OR d.type LIKE ? ORDER BY d.rowid DESC LIMIT 8", (like, like, like)).fetchall():
            hits.append({"id": row["id"], "type": "document", "title": row["title"], "subtitle": f"{row['project_name']} · {row['type']}", "projectId": row["project_id"], "snippet": snippet(row["content"])})
        for row in self.db.execute("SELECT d.id, d.title, d.version, d.version_id, d.sections_json, d.project_id, p.name AS project_name FROM prd_documents d JOIN projects p ON p.id = d.project_id WHERE d.title LIKE ? OR d.sections_json LIKE ? ORDER BY d.rowid DESC LIMIT 8", (like, like)).fetchall():
            sections = []
            try:
                parsed = json.loads(row["sections_json"] or "[]")
                for section in parsed if isinstance(parsed, list) else []:
                    sections.append(section if isinstance(section, str) else f"{section.get('title') or ''} {section.get('body') or ''}")
            except Exception:
                sections = []
            hits.append({"id": row["id"], "type": "prd", "title": row["title"], "subtitle": f"{row['project_name']} · PRD {row['version']}", "projectId": row["project_id"], "versionId": row["version_id"], "snippet": snippet("\n".join(sections))})
        for row in self.db.execute("SELECT s.id, s.name, s.description, s.instructions, s.project_id, p.name AS project_name FROM skills s JOIN projects p ON p.id = s.project_id WHERE s.name LIKE ? OR s.description LIKE ? OR s.instructions LIKE ? ORDER BY s.rowid DESC LIMIT 8", (like, like, like)).fetchall():
            hits.append({"id": row["id"], "type": "skill", "title": row["name"], "subtitle": f"{row['project_name']} · {row['description'] or ''}", "projectId": row["project_id"], "snippet": snippet(f"{row['description'] or ''}\n{row['instructions'] or ''}")})
        for row in self.db.execute("SELECT w.id, w.name, w.description, w.steps_json, w.project_id, p.name AS project_name FROM workflows w JOIN projects p ON p.id = w.project_id WHERE w.name LIKE ? OR w.description LIKE ? OR w.steps_json LIKE ? ORDER BY w.rowid DESC LIMIT 8", (like, like, like)).fetchall():
            try:
                steps = json.loads(row["steps_json"] or "[]")
                step_text = "\n".join(str(item) for item in steps) if isinstance(steps, list) else ""
            except Exception:
                step_text = ""
            hits.append({"id": row["id"], "type": "workflow", "title": row["name"], "subtitle": f"{row['project_name']} · {row['description'] or ''}", "projectId": row["project_id"], "snippet": snippet(f"{row['description'] or ''}\n{step_text}")})
        return hits

    @staticmethod
    def _repository_applies_to_unit(repository, business_unit_id):
        bindings = repository.get("bindings") or []
        if bindings:
            return bool(business_unit_id and any(binding.get("businessUnitId") == business_unit_id for binding in bindings))
        units = repository.get("businessUnitIds") or []
        return not units or bool(business_unit_id and business_unit_id in units)

    # ---- vault persistence (encryption remains the Electron safeStorage boundary) ----
    @staticmethod
    def _normalize_domains(values):
        result = []
        for raw in values or []:
            value = re.sub(r"^https?://", "", str(raw or "").strip().lower())
            value = re.sub(r"/.*$", "", value)
            if value and value not in result:
                result.append(value)
        return result

    def record_vault_audit(self, project_id, entry_id, action, detail):
        self.db.execute(
            "INSERT INTO vault_audit (id, project_id, entry_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (_js_id("vaudit"), project_id, entry_id, action, detail or "", iso_now()),
        )

    def _assert_vault_environment(self, project_id, environment_id):
        row = self.db.execute(
            "SELECT id FROM project_environments WHERE id = ? AND project_id = ?", (environment_id, project_id)
        ).fetchone()
        if not row:
            raise ValueError("环境不存在")

    def create_vault_entry(self, project_id, input):
        input = input or {}
        site = str(input.get("site") or "").strip()
        if not site:
            raise ValueError("站点名称不能为空")
        entry_type = _normalize_vault_entry_type(input.get("type"), strict=True)
        self._assert_vault_environment(project_id, input.get("environmentId", ""))
        entry_id = _js_id("vault")
        now = iso_now()
        self.db.execute(
            "INSERT INTO vault_entries (id, project_id, environment_id, type, site, url, username, password_encrypted, note, strength, "
            "password_updated_at, allow_reveal, allow_copy, allow_auto_fill, allowed_domains_json, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (entry_id, project_id, input.get("environmentId", ""), entry_type, site, str(input.get("url") or "").strip(),
             str(input.get("username") or "").strip(), input.get("passwordEncrypted") or "", str(input.get("note") or "").strip(),
             input.get("strength") or "", now, 0 if input.get("allowReveal") is False else 1,
             0 if input.get("allowCopy") is False else 1, 1 if input.get("allowAutoFill") else 0,
             _json_compact(self._normalize_domains(input.get("allowedDomains") or [])), now, "刚刚"),
        )
        self.record_vault_audit(project_id, entry_id, "创建条目", site)
        self.db.commit()
        return next(item for item in self.vault_entries_list(project_id) if item["id"] == entry_id)

    def update_vault_entry(self, entry_id, input):
        input = input or {}
        row = self.db.execute("SELECT * FROM vault_entries WHERE id = ?", (entry_id,)).fetchone()
        if not row:
            raise ValueError("密码条目不存在")
        if input.get("environmentId"):
            self._assert_vault_environment(row["project_id"], input["environmentId"])
        site = str(input.get("site") if input.get("site") is not None else row["site"]).strip()
        if not site:
            raise ValueError("站点名称不能为空")
        entry_type = (
            _normalize_vault_entry_type(row["type"] if "type" in row.keys() else "website")
            if input.get("type") is None
            else _normalize_vault_entry_type(input.get("type"), strict=True)
        )
        domains = _parse_list(row["allowed_domains_json"] or "[]") if input.get("allowedDomains") is None else self._normalize_domains(input.get("allowedDomains"))
        password_changed = bool(input.get("passwordEncrypted"))
        self.db.execute(
            "UPDATE vault_entries SET environment_id = ?, type = ?, site = ?, url = ?, username = ?, password_encrypted = ?, note = ?, "
            "strength = ?, password_updated_at = ?, allow_reveal = ?, allow_copy = ?, allow_auto_fill = ?, allowed_domains_json = ?, updated_at = ? WHERE id = ?",
            (input.get("environmentId") if input.get("environmentId") is not None else row["environment_id"], entry_type, site,
             input.get("url") if input.get("url") is not None else row["url"],
             input.get("username") if input.get("username") is not None else row["username"],
             input.get("passwordEncrypted") if input.get("passwordEncrypted") is not None else row["password_encrypted"],
             input.get("note") if input.get("note") is not None else row["note"],
             input.get("strength") if input.get("strength") is not None else row["strength"],
             iso_now() if password_changed else (row["password_updated_at"] or ""),
             row["allow_reveal"] if input.get("allowReveal") is None else (1 if input.get("allowReveal") else 0),
             row["allow_copy"] if input.get("allowCopy") is None else (1 if input.get("allowCopy") else 0),
             row["allow_auto_fill"] if input.get("allowAutoFill") is None else (1 if input.get("allowAutoFill") else 0),
             _json_compact(domains), "刚刚", entry_id),
        )
        permission_changed = any(input.get(key) is not None for key in ("allowReveal", "allowCopy", "allowAutoFill", "allowedDomains"))
        self.record_vault_audit(row["project_id"], entry_id, "更新权限" if permission_changed else ("更新密码" if password_changed else "更新条目"), site)
        self.db.commit()
        return next(item for item in self.vault_entries_list(row["project_id"]) if item["id"] == entry_id)

    def export_vault(self, project_id):
        environments = [{
            "id": env["id"], "name": env.get("name", ""), "kind": env.get("kind", ""),
            "baseUrl": env.get("baseUrl", ""), "isCurrent": bool(env.get("isCurrent")),
        } for env in self.environments_list(project_id)]
        entries = []
        for entry in self.vault_entries_list(project_id):
            row = self.db.execute("SELECT password_encrypted FROM vault_entries WHERE id = ?", (entry["id"],)).fetchone()
            entries.append({
                "environmentId": entry["environmentId"], "type": entry.get("type") or "website",
                "site": entry["site"], "url": entry["url"],
                "username": entry["username"], "passwordEncrypted": row["password_encrypted"], "note": entry["note"],
                "strength": entry["strength"], "passwordUpdatedAt": entry["passwordUpdatedAt"],
                "allowReveal": entry["allowReveal"], "allowCopy": entry["allowCopy"], "allowAutoFill": entry["allowAutoFill"],
                "allowedDomains": entry["allowedDomains"],
            })
        return json.dumps({
            "schemaVersion": 1, "exportedAt": iso_now(),
            "note": "密码使用当前系统安全存储加密，导出文件仅适合当前系统用户备份；跨机器导入后可能需要重新录入密码。",
            "environments": environments, "entries": entries,
        }, ensure_ascii=False, indent=2)

    def import_vault(self, serialized):
        try:
            data = json.loads(serialized)
        except Exception:
            raise ValueError("密码箱文件不是有效的 JSON")
        if not isinstance(data, dict) or data.get("schemaVersion") != 1:
            raise ValueError("不支持的密码箱导入格式")
        current = self.db.execute("SELECT value FROM settings WHERE key = 'current_project_id'").fetchone()
        if not current:
            raise ValueError("尚未打开工作空间")
        project_id = current["value"]
        env_map, environment_count, entry_count = {}, 0, 0
        existing_envs = self.environments_list(project_id)
        for item in data.get("environments") if isinstance(data.get("environments"), list) else []:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            kind = str(item.get("kind") or "本地")
            existing = next((env for env in existing_envs if env.get("name") == name and env.get("kind") == kind), None)
            if existing:
                env_map[str(item.get("id") or "")] = existing["id"]
                continue
            created = self.create_environment(project_id, {"name": name, "kind": kind, "baseUrl": str(item.get("baseUrl") or ""), "isCurrent": False})
            env_map[str(item.get("id") or "")] = created["id"]
            existing_envs.append(created)
            environment_count += 1
        for item in data.get("entries") if isinstance(data.get("entries"), list) else []:
            if not isinstance(item, dict):
                continue
            environments = self.environments_list(project_id)
            environment_id = env_map.get(str(item.get("environmentId") or "")) or (environments[0]["id"] if environments else None)
            site = str(item.get("site") or "").strip()
            password_encrypted = str(item.get("passwordEncrypted") or "")
            if not environment_id or not site or not password_encrypted:
                continue
            created = self.create_vault_entry(project_id, {
                "environmentId": environment_id, "type": _normalize_vault_entry_type(item.get("type")),
                "site": site, "url": str(item.get("url") or ""),
                "username": str(item.get("username") or ""), "passwordEncrypted": password_encrypted,
                "note": str(item.get("note") or ""), "strength": str(item.get("strength") or "中"),
                "allowReveal": item.get("allowReveal") is not False, "allowCopy": item.get("allowCopy") is not False,
                "allowAutoFill": item.get("allowAutoFill") is True,
                "allowedDomains": [str(domain) for domain in item.get("allowedDomains")] if isinstance(item.get("allowedDomains"), list) else [],
            })
            self.record_vault_audit(project_id, created["id"], "导入条目", created["site"])
            entry_count += 1
        self.db.commit()
        return {"environments": environment_count, "entries": entry_count}

    def document_export_markdown(self, project_id, document_id):
        doc = next((item for item in self.documents_list(project_id) if item.get("id") == document_id), None)
        if not doc:
            raise ValueError("文档不存在")
        return f"# {doc['title']}\n\n> {doc['type']} · {doc['status']} · {doc['updatedAt']}\n\n{doc.get('content') or ''}\n"

    def documents_export_all_markdown(self, project_id):
        project = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not project:
            raise ValueError("项目不存在")
        docs = self.documents_list(project_id)
        if docs:
            content = f"# {project['name']} · 项目文档\n\n" + "\n---\n\n".join(
                f"# {doc['title']}\n\n> {doc['type']} · {doc['status']} · {doc['updatedAt']}\n\n{doc.get('content') or ''}\n" for doc in docs
            )
        else:
            content = f"# {project['name']} · 项目文档\n\n当前项目还没有文档。\n"
        return {"content": content, "count": len(docs)}

    def vault_fill_candidates(self, project_id, target_url):
        from urllib.parse import urlparse
        def host_of(value):
            raw = str(value or "").strip()
            try:
                parsed = urlparse(raw)
                host = (parsed.hostname or raw).lower()
            except Exception:
                host = raw.lower()
            return re.sub(r"^www\.", "", host)
        parsed = urlparse(str(target_url or ""))
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("url 参数必须是有效的 http/https 地址")
        host = re.sub(r"^www\.", "", parsed.hostname.lower())
        environments = self.environments_list(project_id)
        env_names = {env["id"]: env.get("name", "") for env in environments}
        result = []
        for entry in self.vault_entries_list(project_id):
            if (entry.get("type") or "website") != "website":
                continue
            if not entry.get("allowAutoFill"):
                continue
            patterns = entry.get("allowedDomains") or ([host_of(entry.get("url"))] if entry.get("url") else [])
            matched = False
            for raw in patterns:
                clean = host_of(raw)
                if not clean:
                    continue
                if clean.startswith("*."):
                    suffix = clean[2:]
                    matched = host == suffix or host.endswith("." + suffix)
                else:
                    matched = host == clean or host.endswith("." + clean)
                if matched:
                    break
            if not matched:
                continue
            row = self.db.execute("SELECT password_encrypted FROM vault_entries WHERE id = ?", (entry["id"],)).fetchone()
            result.append({
                "id": entry["id"], "site": entry["site"], "url": entry["url"], "username": entry["username"],
                "passwordEncrypted": row["password_encrypted"] if row else "", "environment": env_names.get(entry.get("environmentId"), ""),
                "strength": entry.get("strength", ""), "projectId": project_id, "host": host,
            })
        return result

    def get_existing_functionality_snapshot(self, project_id, options=None):
        options = options or {}
        if not self.db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone():
            raise ValueError("项目不存在")
        units = self.business_units_list(project_id)
        business_unit_id = options.get("businessUnitId")
        repositories = [
            repo for repo in self._repository_views(project_id, business_unit_id)
            if repo.get("enabled")
        ]
        snapshot_repositories = [
            intelligence.to_existing_functionality_repository(repo, intelligence.repository_scope_label(repo, units))
            for repo in repositories
        ]
        requirement_rows = self.db.execute(
            "SELECT id, title, version_label, design_status, design_logic, design_flows_json, business_unit_id "
            "FROM requirements WHERE project_id = ? ORDER BY rowid ASC", (project_id,)
        ).fetchall()
        requirements = []
        for row in requirement_rows:
            if business_unit_id and row["business_unit_id"] and row["business_unit_id"] != business_unit_id:
                continue
            requirements.append({
                "id": row["id"], "title": row["title"], "versionLabel": row["version_label"],
                "designStatus": row["design_status"] or "待确认", "designLogic": row["design_logic"] or "",
                "designFlows": [str(item) for item in _parse_list(row["design_flows_json"] or "")],
            })
        matches = []
        if options.get("text"):
            matches = intelligence.match_existing_features(
                options["text"], repositories, options.get("limit") or 18, requirements
            )
        return intelligence.make_existing_functionality_snapshot(snapshot_repositories, requirements, matches)

    # ---- generated documents / BRP ---------------------------------------

    def _resolve_delivery_version_id(self, project_id, version_id=None):
        versions = self.versions_list(project_id)
        version = next((item for item in versions if item.get("id") == version_id), None) or next(
            (item for item in versions if item.get("isCurrent")), None
        ) or (versions[0] if versions else None)
        if not version:
            raise ValueError("当前项目还没有版本")
        return version["id"]

    def delivery_overview(self, project_id, version_id, config, configured):
        resolved = self._resolve_delivery_version_id(project_id, version_id)
        return delivery_spec.get_delivery_overview(
            self.db, project_id, resolved, delivery_spec.delivery_model_summary(config or {}, configured)
        )

    def _record_delivery_usage(self, project_id, config, usage):
        if not usage or int(usage.get("promptTokens") or 0) + int(usage.get("completionTokens") or 0) <= 0:
            return
        record = dict(usage)
        record["estimatedCost"] = ai_client.estimate_usage_cost(usage, config or {})
        self.record_model_usage(project_id, None, (config or {}).get("provider", ""), (config or {}).get("model", ""), record)

    def delivery_generate(self, project_id, version_id, kind, config, api_key, configured):
        config = config or {}
        resolved = self._resolve_delivery_version_id(project_id, version_id)
        context = delivery_spec.build_generation_context(self.db, project_id, resolved)
        project = context.get("project") or {}
        version = context.get("version") or {}
        requirements = context.get("requirements") or []
        if kind == "brp":
            template = delivery_spec.get_effective_brp_template(self.db, project_id)
            if not requirements:
                raise ValueError("当前版本还没有需求，无法生成 BRP")
            mode = "local"
            if configured and config.get("provider") != "demo":
                response = ai_client.chat_completion(config, api_key, delivery_spec.build_brp_messages(context, template), [], {"maxTokens": 6000})
                self._record_delivery_usage(project_id, config, response.get("usage") or {})
                content = delivery_spec.strip_model_markdown_fence(response.get("content") or "")
                mode = "model"
            else:
                if template and not is_default_delivery_template(template):
                    raise ValueError(f"项目已启用自定义 BRP 模板「{template.get('name', '')} v{template.get('version', '')}」，本地结构化草稿只支持内置格式。请配置可用模型后生成。")
                content = delivery_spec.build_local_brp_draft(context)
            if not re.match(r"^#\s+", content):
                content = f"# {project.get('name', '')} · 版本 {version.get('label', '')} BRP\n\n{content}"
            errors = delivery_spec.preflight_brp_draft(context, content, template)
            if errors:
                raise ValueError("BRP 未通过强约束检查，未写入草稿：" + "；".join(errors[:6]))
            self.save_brp(project_id, resolved, {"title": f"版本 {version.get('label', '')} BRP", "content": content})
            self._set_setting(f"delivery_brp_structure:{project_id}:{resolved}", _json_compact(delivery_spec.parse_brp_structured_sections(content)))
            self.db.commit()
            return {
                "kind": "brp", "mode": mode, "title": f"版本 {version.get('label', '')} BRP",
                "message": "已按 BRP 强约束生成草稿并经结构预检；请核对来源、补齐待确认项后人工确认。" if mode == "model" else "未配置可用模型，已按本地结构化契约生成 BRP 草稿；未调用模型，不代表 AI 建议。",
            }
        if kind == "prd":
            template = delivery_spec.get_active_delivery_template(self.db, project_id, "prd")
            if not requirements:
                raise ValueError("当前版本还没有需求，无法生成 PRD")
            if not self._get_brp(project_id, resolved):
                raise ValueError("PRD 要结合当前版本 BRP 和原型生成，请先生成 BRP 业务基线。")
            mode = "local"
            if configured and config.get("provider") != "demo":
                response = ai_client.chat_completion(config, api_key, delivery_spec.build_prd_messages(context, template), [], {"maxTokens": 8000})
                self._record_delivery_usage(project_id, config, response.get("usage") or {})
                draft = delivery_spec.parse_model_prd(response.get("content") or "")
                mode = "model"
            else:
                if template and not is_default_delivery_template(template):
                    raise ValueError(f"项目已启用自定义 PRD 模板「{template.get('name', '')} v{template.get('version', '')}」，本地结构化草稿只支持内置格式。请配置可用模型后生成。")
                draft = delivery_spec.build_local_prd_draft(self.db, context)
            errors = delivery_spec.preflight_prd_draft(context, draft, template)
            if errors:
                raise ValueError("PRD 未通过强约束检查，未写入草稿：" + "；".join(errors[:6]))
            points = [point for requirement in requirements for point in (requirement.get("points") or [])]
            structured_sections = []
            for section in draft.get("sections") or []:
                body = section.get("body") or ""
                derived = delivery_spec.structured_fields_from_markdown(body)
                enriched = dict(section)
                enriched["sourceRefs"] = section.get("sourceRefs") or derived.get("sourceRefs") or []
                enriched["requirementPointIds"] = section.get("requirementPointIds") or [point.get("id") for point in points if point.get("title") and point.get("title") in body]
                enriched["openQuestions"] = section.get("openQuestions") or derived.get("openQuestions") or []
                structured_sections.append(enriched)
            self.save_prd(project_id, resolved, {"title": draft.get("title", ""), "version": draft.get("version", ""), "sections": structured_sections})
            return {
                "kind": "prd", "mode": mode, "title": draft.get("title", ""),
                "message": "已按 PRD 强约束生成草稿，自动抓取当前版本原型截图并完成结构预检；请核对校验结果后人工确认。" if mode == "model" else "未配置可用模型，已按本地结构化契约生成 PRD 草稿并抓取原型截图；未调用模型，不代表 AI 建议。",
            }
        raise ValueError("不支持的交付物类型")

    def delivery_confirm(self, project_id, version_id, kind, accepted_warning_ids, config, configured):
        if kind not in ("brp", "prototype", "prd"):
            raise ValueError("不支持的交付物类型")
        resolved = self._resolve_delivery_version_id(project_id, version_id)
        current = delivery_spec.get_delivery_overview(self.db, project_id, resolved, delivery_spec.delivery_model_summary(config or {}, configured))
        artifact = next((item for item in current.get("artifacts") or [] if item.get("kind") == kind), None)
        if not artifact:
            raise ValueError("交付物类型不存在")
        if configured and (config or {}).get("provider") != "demo":
            status = (artifact.get("review") or {}).get("status")
            if status == "not_run":
                raise ValueError("请先运行独立语义审查，审查通过后才能确认基线。")
            if status == "stale":
                raise ValueError("内容已变化，语义审查结果已过期，请重新运行语义审查。")
            if status == "issues":
                review = artifact.get("review") or {}
                if int(review.get("blockCount") or 0) > 0:
                    raise ValueError(f"语义审查仍有 {review.get('blockCount')} 个阻断问题，请先修改并重新审查。")
                warnings = [item for item in review.get("issues") or [] if item.get("severity") == "warn" and item.get("id") not in (accepted_warning_ids or [])]
                if warnings:
                    raise ValueError(f"仍有 {len(warnings)} 项语义审查提示需人工确认接受后方可确认基线。")
        delivery_spec.confirm_delivery_artifact(self.db, project_id, resolved, kind, accepted_warning_ids or [], {
            "review": artifact.get("review"), "localUserLabel": os.environ.get("USERNAME") or os.environ.get("USER") or "本机用户",
        })
        return delivery_spec.get_delivery_overview(self.db, project_id, resolved, delivery_spec.delivery_model_summary(config or {}, configured))

    def delivery_review(self, project_id, version_id, kind, config, api_key, configured):
        if kind not in ("brp", "prd"):
            raise ValueError("模型语义审查仅用于 BRP / PRD；原型请使用结构、覆盖与交互校验。")
        config = config or {}
        resolved = self._resolve_delivery_version_id(project_id, version_id)
        if not configured or config.get("provider") == "demo":
            raise ValueError("语义审查需要配置可用模型；演示模式不调用模型，仅执行 deterministic 规则校验。")
        summary = delivery_spec.delivery_model_summary(config, configured)
        current = delivery_spec.get_delivery_overview(self.db, project_id, resolved, summary)
        artifact = next((item for item in current.get("artifacts") or [] if item.get("kind") == kind), None)
        if not artifact or not artifact.get("exists"):
            raise ValueError("尚未生成该产物，无法运行语义审查")
        if any(item.get("severity") == "block" for item in artifact.get("issues") or []):
            raise ValueError("仍有确定性阻断项，请先修复后再运行语义审查。")
        context = delivery_spec.build_generation_context(self.db, project_id, resolved)
        if kind == "brp":
            draft = (self._get_brp(project_id, resolved) or {}).get("content") or ""
        else:
            prd = self.get_prd(project_id, resolved) or {}
            draft = json.dumps(prd.get("sections") or [], ensure_ascii=False, indent=2)
        template = delivery_spec.get_effective_brp_template(self.db, project_id) if kind == "brp" else delivery_spec.get_active_delivery_template(self.db, project_id, "prd")
        deterministic = [item.get("message") or "" for item in artifact.get("issues") or [] if item.get("severity") == "block"]
        response = ai_client.chat_completion(config, api_key, delivery_spec.build_semantic_review_messages(kind, context, draft, deterministic, template), [], {"maxTokens": 3000})
        self._record_delivery_usage(project_id, config, response.get("usage") or {})
        parsed = delivery_spec.parse_semantic_review_result(response.get("content") or "")
        digest = delivery_spec.delivery_artifact_digest(self.db, project_id, resolved, kind)
        delivery_spec.save_semantic_review(self.db, project_id, resolved, kind, digest, str(config.get("model") or config.get("provider") or ""), parsed.get("issues") or [])
        return delivery_spec.get_delivery_overview(self.db, project_id, resolved, summary)

    def ai_batch_requirements(self, project_id, input, config=None, api_key=None):
        versions = self.versions_list(project_id)
        requested = (input or {}).get("versionId")
        version = next((item for item in versions if item.get("id") == requested), None) or next(
            (item for item in versions if item.get("isCurrent")), None
        )
        if not version:
            raise ValueError("请先选择业务版本")
        text = str((input or {}).get("text") or "").strip()
        if not text:
            raise ValueError("请输入需要拆分的内容")
        config = config or {}
        items = []
        if config.get("provider") == "demo":
            for line in [line.strip() for line in re.split(r"\r?\n", text) if line.strip()][:30]:
                parts = line.split("|")
                items.append({"title": parts[0].strip(), "summary": "|".join(parts[1:]).strip()})
        else:
            response = ai_client.chat_completion(config, api_key, [
                {"role": "system", "content": "你是产品需求分析助手。把用户输入拆成多条可独立跟踪的需求，只返回 JSON 数组，格式为 [{\"title\":\"需求标题\",\"summary\":\"需求说明\"}]，不要输出 Markdown 或额外解释。每条标题简洁明确，说明保留背景、目标或边界。"},
                {"role": "user", "content": text},
            ], [])
            usage = dict(response.get("usage") or {})
            if int(usage.get("totalTokens") or 0) > 0:
                usage["estimatedCost"] = ai_client.estimate_usage_cost(usage, config)
                self.record_model_usage(project_id, None, config.get("provider", ""), config.get("model", ""), usage)
            raw = str(response.get("content") or "")
            start, end = raw.find("["), raw.rfind("]")
            try:
                parsed = json.loads(raw[start:end + 1] if start >= 0 and end > start else raw)
            except Exception:
                parsed = [{"title": re.sub(r"^[-*\d.\s]+", "", line).strip(), "summary": ""}
                          for line in raw.splitlines() if line.strip()]
            if isinstance(parsed, list):
                for item in parsed[:30]:
                    if not isinstance(item, dict):
                        continue
                    title = str(item.get("title") or item.get("name") or "").strip()
                    summary = str(item.get("summary") or item.get("description") or "").strip()
                    if title:
                        items.append({"title": title, "summary": summary})
        if not items:
            raise ValueError("没有识别出可创建的需求")
        created_ids = []
        for item in items[:30]:
            created = self.create_requirement(project_id, {
                "title": item["title"], "summary": item["summary"], "versionId": version["id"],
                "businessUnitId": version.get("businessUnitId"), "priority": (input or {}).get("priority") or "P1",
            })
            created_ids.append(created["requirementId"])
        all_requirements = self.requirements_list(project_id)
        return {"created": [item for item_id in created_ids for item in all_requirements if item.get("id") == item_id]}

    def analyze_requirement_design(self, requirement_id, config=None, api_key=None):
        detail = self.get_requirement_detail(requirement_id)
        fallback_flows = detail.get("designFlows") or [
            item.strip() for item in re.split(r"→|\r?\n", detail.get("designFlow") or "") if item.strip()
        ]
        flows = fallback_flows or [point.get("title") for point in detail.get("points", []) if point.get("title")][:8]
        analysis_text = " ".join([
            detail.get("title") or "", detail.get("summary") or "", detail.get("designFlow") or "",
            detail.get("designNote") or "", " ".join(f"{point.get('title', '')} {point.get('detail', '')}" for point in detail.get("points", [])),
        ])
        existing = self.get_existing_functionality_snapshot(detail["projectId"], {
            "text": analysis_text, "businessUnitId": detail.get("businessUnitId") or None, "limit": 12,
        })
        existing_matches = [intelligence.describe_existing_feature_match(match) for match in (existing.get("matches") or [])[:6]]
        existing_impact = {
            "dimension": "现有功能 / 原逻辑",
            "detail": f"先复用或改造现有能力：{'；'.join(existing_matches)}。沿用已有入口、字段、接口与流程，仅对变更部分标注改造或新增。",
            "status": "待确认",
        } if existing_matches else {
            "dimension": "现有功能 / 原逻辑",
            "detail": "未匹配到直接相关的已有功能；请对照现有模块清单确认无重复建设后，按新增功能设计。" if any(repo.get("indexed") for repo in existing.get("repositories") or []) else "尚未加载代码库索引，无法核对原有功能逻辑；请先加载代码记忆或补充依据，并将相关判断标注【待确认】。",
            "status": "待确认",
        }
        existing_hint = f"先对照现有功能：{'；'.join(existing_matches[:4])}，复用可复用的原逻辑，仅对差异部分改造或新增。" if existing_matches else ""
        design = {
            "logic": f"{existing_hint}围绕“{detail['title']}”检查逻辑变更、权限边界与下游影响；当前版本 {detail['versionLabel']}，涉及 {len(detail.get('points') or [])} 个需求点。",
            "impacts": [
                existing_impact,
                {"dimension": "页面", "detail": f"与“{detail['title']}”相关的页面、字段和交互需要同步调整", "status": "待确认"},
                {"dimension": "流程", "detail": " → ".join(flows) if flows else "关键流程待补充", "status": "待确认"},
                {"dimension": "权限 / 数据", "detail": "确认角色、可见范围、数据字段与接口兼容性", "status": "待确认"},
                {"dimension": "测试 / 验收", "detail": "；".join(point.get("title", "") for point in detail.get("points") or []) if detail.get("points") else "补充验收标准", "status": "待确认"},
            ],
            "flows": flows or [detail["title"]],
        }
        config = config or {}
        if config.get("provider") != "demo" and (config.get("provider") == "ollama" or config.get("hasApiKey")):
            try:
                response = ai_client.chat_completion(config, api_key, [
                    {"role": "system", "content": "你是产品需求设计助手。必须先根据 existingFunctionality（来自代码库索引与既有需求的现有功能与原逻辑）梳理 As-Is：需求涉及哪些已有页面、路由、接口、数据模型与流程，哪些可以复用，哪些需要改造，哪些确实是新增；再输出 To-Be 的逻辑变更、影响范围与关键流程。严禁忽略已有功能重复设计，引用已有功能时写明名称；不确定的信息标【待确认】。只返回 JSON：{\"logic\":\"先写现有功能与原逻辑，再写逻辑变更说明\",\"impacts\":[{\"dimension\":\"现有功能 / 原逻辑\",\"detail\":\"复用、改造、新增的具体说明\",\"status\":\"待确认\"}],\"flows\":[\"步骤1\",\"步骤2\"]}。维度可包含现有功能 / 原逻辑、页面、流程、权限/数据、定时任务、数据/接口、测试/验收。不要输出 Markdown。"},
                    {"role": "user", "content": json.dumps({
                        "title": detail["title"], "summary": detail.get("summary") or "", "version": detail["versionLabel"],
                        "points": [{"title": point.get("title", ""), "detail": point.get("detail", ""), "status": point.get("status", "")} for point in detail.get("points") or []],
                        "designFlow": detail.get("designFlow") or "", "designNote": detail.get("designNote") or "",
                        "existingFunctionality": {
                            "summary": (existing.get("summary") or "")[:4500],
                            "matches": [{"kind": match.get("kind"), "label": match.get("label"), "repository": match.get("repositoryName"), "detail": match.get("detail"), "score": match.get("score")} for match in (existing.get("matches") or [])[:14]],
                        },
                    }, ensure_ascii=False)},
                ], [])
                usage = dict(response.get("usage") or {})
                if int(usage.get("totalTokens") or 0) > 0:
                    usage["estimatedCost"] = ai_client.estimate_usage_cost(usage, config)
                    self.record_model_usage(detail["projectId"], None, config.get("provider", ""), config.get("model", ""), usage)
                raw = str(response.get("content") or "")
                start, end = raw.find("{"), raw.rfind("}")
                if start >= 0 and end > start:
                    parsed = json.loads(raw[start:end + 1])
                    if parsed.get("logic"):
                        design["logic"] = parsed["logic"]
                    if isinstance(parsed.get("impacts"), list) and parsed["impacts"]:
                        design["impacts"] = [{"dimension": str(item.get("dimension") or "").strip(), "detail": str(item.get("detail") or "").strip(), "status": str(item.get("status") or "待确认").strip()} for item in parsed["impacts"] if isinstance(item, dict)]
                        design["impacts"] = [item for item in design["impacts"] if item["dimension"] and item["detail"]]
                    if isinstance(parsed.get("flows"), list) and parsed["flows"]:
                        design["flows"] = [str(flow).strip() for flow in parsed["flows"] if str(flow).strip()]
            except Exception:
                pass
        self.save_requirement_design(requirement_id, {
            "designLogic": design["logic"], "designImpacts": design["impacts"],
            "designFlows": design["flows"], "designStatus": "待确认",
        })
        return self.get_requirement_detail(requirement_id)

    def _get_brp(self, project_id, version_id):
        if not version_id:
            return None
        for document in self.documents_list(project_id):
            if document.get("type") == "BRP" and document.get("versionId") == version_id:
                return document
        return None

    def _upsert_generated_document(self, project_id, input):
        context = self.resolve_document_context(project_id, {
            "businessUnitId": input.get("businessUnitId") or None, "versionId": input.get("versionId") or None,
        })
        documents = self.documents_list(project_id)
        existing = next((
            doc for doc in documents
            if doc.get("type") == input["type"] and doc.get("versionId") == context["versionId"]
            and (not input.get("uniqueByTitle") or doc.get("title") == input["title"])
        ), None)
        if existing is None:
            existing = next((
                doc for doc in documents
                if doc.get("type") == input["type"] and not doc.get("versionId")
                and doc.get("title") == input["title"]
            ), None)
        status = input.get("status") or "草稿"
        if existing:
            if (
                existing.get("title") == input["title"] and existing.get("content") == input["content"]
                and existing.get("status") == status and existing.get("folderId") == context["folderId"]
                and (existing.get("businessUnitId") or None) == context["businessUnitId"]
                and (existing.get("versionId") or None) == context["versionId"]
            ):
                return existing
            return self.update_document(existing["id"], {
                "title": input["title"], "content": input["content"], "status": status,
                "folderId": context["folderId"], "businessUnitId": context["businessUnitId"],
                "versionId": context["versionId"],
            })
        return self.create_document(project_id, {
            "title": input["title"], "type": input["type"], "content": input["content"], "status": status,
            "folderId": context["folderId"], "businessUnitId": context["businessUnitId"],
            "versionId": context["versionId"], "enabled": input.get("enabled") is True,
        })

    def generate_brp(self, project_id, version_id=None):
        context = self.resolve_document_context(project_id, {"versionId": version_id or None})
        generation = delivery_spec.build_generation_context(self.db, project_id, context["versionId"])
        content = delivery_spec.build_local_brp_draft(generation)
        return self._upsert_generated_document(project_id, {
            "type": "BRP", "title": f"版本 {context['versionLabel']} BRP", "content": content,
            "status": "草稿", "versionId": context["versionId"], "businessUnitId": context["businessUnitId"],
            "uniqueByTitle": False,
        })

    def save_brp(self, project_id, version_id, input):
        context = self.resolve_document_context(project_id, {"versionId": version_id or None})
        existing = self._get_brp(project_id, context["versionId"])
        title = str((input or {}).get("title") or "").strip()
        content = str((input or {}).get("content") or "")
        if existing:
            return self.update_document(existing["id"], {
                "title": title or existing["title"], "content": content, "status": "草稿",
                "folderId": context["folderId"], "businessUnitId": context["businessUnitId"],
                "versionId": context["versionId"],
            })
        return self.create_document(project_id, {
            "title": title or f"版本 {context['versionLabel']} BRP", "type": "BRP", "content": content,
            "status": "草稿", "folderId": context["folderId"], "businessUnitId": context["businessUnitId"],
            "versionId": context["versionId"],
        })

    # ---- PRD --------------------------------------------------------------

    def _record_prd_revision(self, project_id, version_id, source):
        row = self.db.execute(
            "SELECT * FROM prd_documents WHERE project_id = ? AND version_id = ?", (project_id, version_id)
        ).fetchone()
        if not row:
            return
        self.db.execute(
            "INSERT INTO prd_revisions (id, project_id, version_id, title, version, sections_json, source, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (_js_id("prdrev"), project_id, version_id, row["title"], row["version"],
             row["sections_json"], source, iso_now()),
        )

    def _sync_prd_document(self, project_id, version_id):
        prd = self.get_prd(project_id, version_id)
        if not prd:
            raise ValueError("该版本还没有 PRD")
        screenshot_section_index = next((
            index for index, section in enumerate(prd.get("sections") or [])
            if re.search(r"页面|原型|交互|界面|prototype", f"{section.get('title') or ''}\n{section.get('body') or ''}", re.I)
        ), -1)
        screenshot_section_index = max(0, screenshot_section_index)
        screenshot_lines = []
        for shot in prd.get("screenshots") or []:
            screenshot_lines.extend([
                f"![{shot.get('screenTitle', '')}]({shot.get('filePath', '')})",
                f"*{shot.get('requirementTitle', '')} · {shot.get('screenTitle', '')}*", "",
            ])
        lines = [f"# {prd['title']}", "", f"> 版本 {prd['version']} · 更新于 {prd['updatedAt']}", ""]
        for index, section in enumerate(prd.get("sections") or []):
            lines.extend([f"## {section.get('title', '')}", "", section.get("body", ""), ""])
            if prd.get("screenshots") and index == screenshot_section_index:
                lines.extend(["### 界面截图", "", *screenshot_lines])
        return self._upsert_generated_document(project_id, {
            "type": "PRD", "title": prd["title"], "content": "\n".join(lines),
            "status": "草稿", "versionId": version_id, "uniqueByTitle": False,
        })

    def _generate_template_prd(self, project_id, version_id):
        existing = self.get_prd(project_id, version_id)
        if existing:
            self._record_prd_revision(project_id, version_id, "before-update")
        version = self.db.execute(
            "SELECT * FROM versions WHERE id = ? AND project_id = ?", (version_id, project_id)
        ).fetchone()
        if not version:
            raise ValueError("版本不存在")
        if not self._get_brp(project_id, version_id):
            self.generate_brp(project_id, version_id)
        generation = delivery_spec.build_generation_context(self.db, project_id, version_id)
        draft = delivery_spec.build_local_prd_draft(self.db, generation)
        sections_json = _json_compact(draft.get("sections") or [])
        if existing:
            self.db.execute(
                "UPDATE prd_documents SET updated_at = ?, sections_json = ? WHERE id = ?",
                ("刚刚", sections_json, existing["id"]),
            )
        else:
            self.db.execute(
                "INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (f"prd-{version_id}", project_id, version_id, f"版本 {version['label']} PRD", "v0.1", "刚刚", sections_json, iso_now()),
            )
        self._record_prd_revision(project_id, version_id, "template:standard")
        self._sync_prd_document(project_id, version_id)
        self.db.commit()
        return self.get_prd(project_id, version_id)

    def generate_prd(self, project_id, version_id, template="standard"):
        if template == "standard":
            return self._generate_template_prd(project_id, version_id)
        existing = self.get_prd(project_id, version_id)
        if existing:
            self._record_prd_revision(project_id, version_id, "before-update")
        version = self.db.execute(
            "SELECT * FROM versions WHERE id = ? AND project_id = ?", (version_id, project_id)
        ).fetchone()
        if not version:
            raise ValueError("版本不存在")
        requirements = [item for item in self.requirements_list(project_id) if item.get("versionLabel") == version["label"]]
        brp = self._get_brp(project_id, version_id) or self.generate_brp(project_id, version_id)
        brp_body = re.sub(r"^# .*\n+", "", brp.get("content") or "", count=1).strip()[:5000] or "当前版本尚未生成 BRP。"
        page_lines = []
        if requirements:
            first_requirement = requirements[0]
            version_prototype = self.get_version_prototype(version["id"])
            if not version_prototype or not version_prototype.get("html") or "interactive-prototype-v2" not in version_prototype["html"]:
                self.generate_requirement_prototype(first_requirement["id"])
                version_prototype = self.get_version_prototype(version["id"])
            screens = self.get_requirement_prototype_screens(first_requirement["id"])
            page_lines.append(f"### 版本 {version['label']} 原型（聚合全部需求设计范围）")
            page_lines.append("包含需求：" + "、".join(item.get("title") or "" for item in requirements))
            if screens:
                page_lines.extend(f"{index}. {screen}" for index, screen in enumerate(screens, 1))
            else:
                page_lines.append("- 原型尚未生成页面")
        existing_for_prd = self.get_existing_functionality_snapshot(project_id, {
            "businessUnitId": version["business_unit_id"],
            "text": " ".join(f"{item.get('title') or ''} {item.get('summary') or ''}" for item in requirements),
        })
        existing_prd_body = "\n".join(filter(None, [
            "### 已有功能与原逻辑对照",
            (existing_for_prd.get("summary") or "")[:2400],
            "相关已有功能：" + "；".join(
                intelligence.describe_existing_feature_match(match) for match in existing_for_prd.get("matches", [])[:8]
            ) if existing_for_prd.get("matches") else "",
        ]))
        prototypes_body = (
            ("\n".join(page_lines) if page_lines else "当前版本尚未关联需求或原型。")
            + "\n\n" + existing_prd_body
        )
        risks = self.generate_version_risks(project_id, version_id)
        risk_body = "\n".join(
            f"- [{risk['severity']}] {risk['title']}（{risk['riskType']}）：{risk['detail']}" for risk in risks[:12]
        ) if risks else "暂未发现跨版本风险。"
        acceptance = "\n".join(
            f"- {requirement['title']}：覆盖需求点、关键流程和原型页面，并通过人工评审。" for requirement in requirements
        ) if requirements else "当前版本尚未关联需求，验收标准待补充。"
        goal_body = version["summary"] or f"版本 {version['label']} 的目标。"
        if template == "lite":
            sections = [
                {"id": "s1", "title": "1. 版本目标", "body": goal_body},
                {"id": "s2", "title": "2. 业务需求（BRP）", "body": brp_body},
                {"id": "s3", "title": "3. 页面与交互（原型）", "body": prototypes_body},
                {"id": "s4", "title": "4. 验收标准", "body": acceptance},
            ]
        elif template == "review":
            sections = [
                {"id": "s1", "title": "1. 版本目标", "body": goal_body},
                {"id": "s2", "title": "2. 业务需求（BRP）", "body": brp_body},
                {"id": "s3", "title": "3. 页面与交互（原型）", "body": prototypes_body},
                {"id": "s4", "title": "4. 版本风险与待确认", "body": risk_body},
                {"id": "s5", "title": "5. 评审结论", "body": "待评审：填写通过、需修改或不通过。"},
            ]
        elif template == "ralph":
            stories, functional_requirements = [], []
            story_index = fr_index = 1
            for requirement in requirements:
                detail = self.get_requirement_detail(requirement["id"])
                points = detail.get("points") or [{"title": detail["title"], "detail": detail.get("summary") or ""}]
                for point in points:
                    evidence = point.get("detail") or detail.get("summary") or f"{requirement['title']} 需要可验证的实现与评审"
                    stories.append("\n".join([
                        f"### US-{story_index:03d}: {point.get('title', '')}",
                        f"**Description:** 作为业务用户，我希望实现「{point.get('title', '')}」，从而完成「{requirement['title']}」对应的业务目标。",
                        "", "**Acceptance Criteria:**", f"- {evidence}", "- 类型检查与构建通过", "- UI 变更需在浏览器中验证",
                    ]))
                    story_index += 1
                    functional_requirements.append(
                        f"- FR-{fr_index}: {point.get('title', '')}" + (f"：{point['detail']}" if point.get("detail") else "")
                    )
                    fr_index += 1
            sections = [
                {"id": "s1", "title": "1. Introduction", "body": goal_body},
                {"id": "s2", "title": "2. Goals", "body": "\n".join(f"- {item['title']}" for item in requirements) if requirements else "当前版本尚未关联需求，目标待补充。"},
                {"id": "s3", "title": "3. User Stories", "body": "\n\n".join(stories) if stories else "当前版本尚未关联需求，无法生成用户故事。"},
                {"id": "s4", "title": "4. Functional Requirements", "body": "\n".join(functional_requirements) if functional_requirements else "当前版本尚未关联需求，功能需求待补充。"},
                {"id": "s5", "title": "5. Non-Goals (Out of Scope)", "body": "本版本不包含未在当前版本需求清单中确认的功能；不改变已确认的业务边界与规则。"},
                {"id": "s6", "title": "6. Design & Technical Considerations", "body": f"### BRP\n{brp_body}\n\n### 原型\n{prototypes_body}"},
                {"id": "s7", "title": "7. Success Metrics", "body": "\n".join(f"- {item['title']} 通过需求点验收并在对应页面完成验证" for item in requirements) if requirements else "待补充可衡量的成功指标。"},
                {"id": "s8", "title": "8. Open Questions", "body": risk_body},
            ]
        else:
            sections = [
                {"id": "s1", "title": "1. 版本目标", "body": goal_body},
                {"id": "s2", "title": "2. 业务需求（BRP）", "body": brp_body},
                {"id": "s3", "title": "3. 页面与交互（原型）", "body": prototypes_body},
                {"id": "s4", "title": "4. 版本风险与待确认", "body": risk_body},
                {"id": "s5", "title": "5. 验收标准", "body": acceptance},
            ]
        sections_json = _json_compact(sections)
        if existing:
            self.db.execute(
                "UPDATE prd_documents SET updated_at = ?, sections_json = ? WHERE id = ?",
                ("刚刚", sections_json, existing["id"]),
            )
        else:
            self.db.execute(
                "INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (f"prd-{version_id}", project_id, version_id, f"版本 {version['label']} PRD", "v0.1", "刚刚", sections_json, iso_now()),
            )
        self._record_prd_revision(project_id, version_id, f"template:{template}")
        self._sync_prd_document(project_id, version_id)
        self.db.commit()
        return self.get_prd(project_id, version_id)

    def save_prd(self, project_id, version_id, input):
        version = self.db.execute(
            "SELECT * FROM versions WHERE id = ? AND project_id = ?", (version_id, project_id)
        ).fetchone()
        if not version:
            raise ValueError("版本不存在")
        raw_sections = (input or {}).get("sections")
        if not isinstance(raw_sections, list) or not raw_sections:
            raise ValueError("PRD 章节不能为空")
        existing = self.get_prd(project_id, version_id)
        now = iso_now()
        sections = [{
            "id": section.get("id") or f"s-{index + 1}",
            "title": section.get("title") or f"章节 {index + 1}",
            "body": section.get("body") or "",
        } for index, section in enumerate(raw_sections)]
        sections_json = _json_compact(sections)
        title = str((input or {}).get("title") or "").strip()
        doc_version = str((input or {}).get("version") or "").strip()
        if existing:
            self.db.execute(
                "UPDATE prd_documents SET title = ?, version = ?, updated_at = ?, sections_json = ? WHERE id = ?",
                (title or existing["title"], doc_version or existing["version"], "刚刚", sections_json, existing["id"]),
            )
        else:
            self.db.execute(
                "INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (_js_id("prd"), project_id, version_id, title or f"版本 {version['label']} PRD",
                 doc_version or "v0.1", "刚刚", sections_json, now),
            )
        self._record_prd_revision(project_id, version_id, "manual")
        self._sync_prd_document(project_id, version_id)
        self.db.commit()
        return self.get_prd(project_id, version_id)

    def list_prd_revisions(self, project_id, version_id):
        rows = self.db.execute(
            "SELECT * FROM prd_revisions WHERE project_id = ? AND version_id = ? ORDER BY rowid DESC LIMIT 30",
            (project_id, version_id),
        ).fetchall()
        return [{
            "id": row["id"], "versionId": row["version_id"], "title": row["title"], "version": row["version"],
            "updatedAt": row["created_at"], "source": row["source"], "sections": _parse_list(row["sections_json"] or "[]"),
        } for row in rows]

    def restore_prd_revision(self, revision_id):
        row = self.db.execute("SELECT * FROM prd_revisions WHERE id = ?", (revision_id,)).fetchone()
        if not row:
            raise ValueError("PRD 历史版本不存在")
        self.db.execute(
            "UPDATE prd_documents SET title = ?, version = ?, updated_at = ?, sections_json = ? "
            "WHERE project_id = ? AND version_id = ?",
            (row["title"], row["version"], "刚刚", row["sections_json"], row["project_id"], row["version_id"]),
        )
        self._record_prd_revision(row["project_id"], row["version_id"], "restore")
        self._sync_prd_document(row["project_id"], row["version_id"])
        self.db.commit()
        return self.get_prd(row["project_id"], row["version_id"])

    def save_prd_screenshots(self, project_id, version_id, screenshots):
        row = self.db.execute(
            "SELECT id FROM prd_documents WHERE project_id = ? AND version_id = ?", (project_id, version_id)
        ).fetchone()
        if not row:
            raise ValueError("该版本还没有 PRD")
        self.db.execute(
            "UPDATE prd_documents SET screenshots_json = ?, updated_at = ? WHERE project_id = ? AND version_id = ?",
            (_json_compact(screenshots or []), "刚刚", project_id, version_id),
        )
        self._sync_prd_document(project_id, version_id)
        self.db.commit()
        return self.get_prd(project_id, version_id)

    # ---- operation manual -------------------------------------------------

    def _get_operation_manual(self, project_id, version_id):
        if not version_id:
            return None
        return next((doc for doc in self.documents_list(project_id) if doc.get("type") == "操作手册" and doc.get("versionId") == version_id), None)

    def generate_operation_manual(self, project_id, version_id=None):
        context = self.resolve_document_context(project_id, {"versionId": version_id or None})
        version = self.db.execute("SELECT * FROM versions WHERE id = ?", (context["versionId"],)).fetchone()
        project = self.db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        requirements = [item for item in self.requirements_list(project_id) if item.get("versionLabel") == version["label"]]
        stamp = datetime.datetime.now().strftime("%Y/%m/%d %H:%M:%S")
        lines = [
            f"# 版本 {version['label']} 操作手册", "",
            f"> 适用项目：{project['name']} · 业务单元：{context['unitName']} · 版本：{version['label']}",
            "> 适用对象：当前项目的业务用户（最终使用者）",
            f"> 生成时间：{stamp}", "",
            "## 1. 手册说明与适用范围", "",
            version["summary"] or project["summary"] or "本手册用于帮助业务用户快速上手并正确使用当前版本的业务功能。", "",
            "- 本手册是当前项目的产出物，面向使用这套系统的业务人员，不介绍研发、发布与内部交付流程。",
            "- 具体页面、字段和操作以实际上线的系统为准；如界面与手册有差异，请以实际系统为准，并联系项目管理员确认。", "",
            "## 2. 本次版本包含的功能", "",
            "\n".join(f"- {item['title']}（{item['priority']}）" for item in requirements) if requirements else "- 当前版本尚未关联需求。", "",
            "## 3. 功能操作说明", "",
        ]
        for requirement in requirements:
            detail = self.get_requirement_detail(requirement["id"])
            lines.extend([f"### {requirement['title']}", ""])
            if detail.get("summary"):
                lines.extend([detail["summary"], ""])
            if detail.get("points"):
                lines.extend(["**主要功能与操作要点：**", ""])
                lines.extend(f"- {point.get('title', '')}" + (f"：{point['detail']}" if point.get("detail") else "") for point in detail["points"])
                lines.append("")
            if detail.get("designLogic"):
                lines.extend(["**操作规则：**", "", detail["designLogic"], ""])
            if detail.get("designFlows"):
                lines.extend(["**操作步骤：**", ""])
                lines.extend(f"{index}. {flow}" for index, flow in enumerate(detail["designFlows"], 1))
                lines.append("")
        if not requirements:
            lines.extend(["当前版本还没有可面向业务用户说明的操作功能。", ""])
        lines.extend([
            "## 4. 使用建议与常见问题", "",
            "- 首次使用：先确认所在业务单元、当前版本以及账号权限，再按本手册的功能顺序操作。",
            "- 找不到功能：确认当前账号是否具备对应权限，并核对实际系统版本；仍有疑问请联系项目管理员。",
            "- 页面与手册不一致：请刷新页面核对当前版本，记录操作路径和页面名称后联系项目支持人员。",
            "- 数据未更新：确认操作是否已保存或被审批，必要时刷新页面后重新查看业务结果。", "",
            "## 5. 版本信息与支持", "",
            f"- 当前版本：{version['label']}（{version['release_status'] or version['status']}）",
            "- 本手册随业务功能与操作流程更新，请使用最新版本；遇到业务规则或权限问题时请联系当前项目的业务负责人。",
        ])
        return self._upsert_generated_document(project_id, {
            "type": "操作手册", "title": f"版本 {version['label']} 操作手册", "content": "\n".join(lines),
            "status": "草稿", "versionId": context["versionId"], "businessUnitId": context["businessUnitId"],
            "uniqueByTitle": False,
        })

    def save_operation_manual(self, project_id, version_id, input):
        context = self.resolve_document_context(project_id, {"versionId": version_id or None})
        existing = self._get_operation_manual(project_id, context["versionId"])
        title = str((input or {}).get("title") or "").strip()
        content = str((input or {}).get("content") or "")
        if existing:
            return self.update_document(existing["id"], {
                "title": title or existing["title"], "content": content, "status": "草稿",
                "folderId": context["folderId"], "businessUnitId": context["businessUnitId"],
                "versionId": context["versionId"],
            })
        return self.create_document(project_id, {
            "title": title or f"版本 {context['versionLabel']} 操作手册", "type": "操作手册", "content": content,
            "status": "草稿", "folderId": context["folderId"], "businessUnitId": context["businessUnitId"],
            "versionId": context["versionId"],
        })

    # ---- cross-version risk checks ---------------------------------------

    def list_risk_items(self, project_id, version_id=None):
        sql = "SELECT * FROM risk_items WHERE project_id = ?"
        params = [project_id]
        if version_id:
            sql += " AND version_id = ?"
            params.append(version_id)
        sql += " ORDER BY CASE severity WHEN '高' THEN 0 WHEN '中' THEN 1 ELSE 2 END, rowid ASC"
        rows = self.db.execute(sql, params).fetchall()
        version_labels = {item["id"]: item.get("label", "") for item in self.versions_list(project_id)}
        requirement_titles = {item["id"]: item.get("title", "") for item in self.requirements_list(project_id)}
        return [{
            "id": row["id"], "projectId": row["project_id"], "businessUnitId": row["business_unit_id"] or None,
            "versionId": row["version_id"], "versionLabel": version_labels.get(row["version_id"], ""),
            "relatedVersionId": row["related_version_id"],
            "relatedVersionLabel": version_labels.get(row["related_version_id"], ""),
            "requirementId": row["requirement_id"],
            "requirementTitle": requirement_titles.get(row["requirement_id"], ""),
            "relatedRequirementId": row["related_requirement_id"],
            "relatedRequirementTitle": requirement_titles.get(row["related_requirement_id"], ""),
            "riskType": row["risk_type"], "severity": row["severity"] if row["severity"] in ("高", "中") else "低",
            "title": row["title"], "detail": row["detail"], "suggestion": row["suggestion"],
            "status": row["status"], "createdAt": row["created_at"], "updatedAt": row["updated_at"],
        } for row in rows]

    def generate_version_risks(self, project_id, version_id):
        version = self.db.execute(
            "SELECT * FROM versions WHERE id = ? AND project_id = ?", (version_id, project_id)
        ).fetchone()
        if not version:
            raise ValueError("版本不存在")
        all_requirements = self.requirements_list(project_id)
        target_requirements = [item for item in all_requirements if item.get("versionLabel") == version["label"]]
        other_versions = [
            item for item in self.versions_list(project_id)
            if item["id"] != version_id and item.get("releaseStatus") != "已上线"
        ]
        candidates = []
        for target in target_requirements:
            target_detail = self.get_requirement_detail(target["id"])
            target_text = _build_risk_text(target_detail)
            target_vector = _embed_text(target_text)
            target_keywords = _risk_terms(target_detail)
            for other_version in other_versions:
                related_requirements = [
                    item for item in all_requirements if item.get("versionLabel") == other_version["label"]
                ]
                for related in related_requirements:
                    related_detail = self.get_requirement_detail(related["id"])
                    related_text = _build_risk_text(related_detail)
                    score = _cosine(target_vector, _embed_text(related_text))
                    shared = _shared_risk_keywords(target_keywords, _risk_terms(related_detail))
                    title_exact = (target.get("title") or "").strip() == (related.get("title") or "").strip()
                    if not title_exact and score < 0.28 and len(shared) < 3:
                        continue
                    if not title_exact and score < 0.2:
                        continue
                    severity = "高" if (title_exact or score >= 0.58 or len(shared) >= 8) else (
                        "中" if (score >= 0.42 or len(shared) >= 4) else "低"
                    )
                    combined = f"{target_text} {related_text}"
                    risk_type = "需求重叠"
                    if re.search(r"接口|API|字段|数据表|数据结构", combined, re.I) and any(
                        re.search(r"接口|字段|数据|API", item, re.I) for item in shared
                    ):
                        risk_type = "接口/数据冲突"
                    elif re.search(r"权限|角色|可见|授权", combined) and any(
                        re.search(r"权限|角色|授权", item) for item in shared
                    ):
                        risk_type = "权限规则冲突"
                    elif re.search(r"状态|流程|审批|节点", combined) and any(
                        re.search(r"状态|流程|审批|节点", item) for item in shared
                    ):
                        risk_type = "流程规则冲突"
                    candidates.append({
                        "relatedVersionId": other_version["id"], "requirementId": target["id"],
                        "relatedRequirementId": related["id"], "riskType": risk_type, "severity": severity,
                        "title": f"{target.get('title', '')} ↔ {related.get('title', '')}",
                        "detail": (
                            f"与未上线版本 {other_version['label']} 的需求「{related.get('title', '')}」存在较高相似度（{score:.2f}）"
                            + (f"，共同涉及：{'、'.join(shared[:8])}" if shared else "")
                            + "。可能产生重复建设、规则不一致或跨版本依赖。"
                        ),
                        "suggestion": "建议确认两者是否合并、拆分或明确先后依赖；如果规则发生变化，请同步更新对应版本的 BRP、PRD 与验收标准。",
                        "score": score,
                    })
        candidates.sort(key=lambda item: item["score"], reverse=True)
        limited = candidates[:80]
        now = iso_now()
        self.db.execute(
            "DELETE FROM risk_items WHERE project_id = ? AND version_id = ?", (project_id, version_id)
        )
        for risk in limited:
            self.db.execute(
                "INSERT INTO risk_items (id, project_id, business_unit_id, version_id, related_version_id, requirement_id, "
                "related_requirement_id, risk_type, severity, title, detail, suggestion, status, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (_js_id("risk"), project_id, version["business_unit_id"], version_id, risk["relatedVersionId"],
                 risk["requirementId"], risk["relatedRequirementId"], risk["riskType"], risk["severity"],
                 risk["title"], risk["detail"], risk["suggestion"], "待确认", now, now),
            )
        if limited:
            lines = [
                f"# 版本 {version['label']} 风险报告", "",
                f"> 生成时间：{now} · 目标版本：{version['label']} · 关联未上线版本对比", "",
                f"共发现 {len(limited)} 条跨版本风险。", "",
            ]
            for index, risk in enumerate(limited, 1):
                lines.extend([
                    f"## {index}. [{risk['severity']}] {risk['title']}", "", f"- 类型：{risk['riskType']}",
                    f"- 详情：{risk['detail']}", f"- 建议：{risk['suggestion']}", "",
                ])
            self._upsert_generated_document(project_id, {
                "type": "风险报告", "title": f"版本 {version['label']} 风险报告", "content": "\n".join(lines),
                "status": "草稿", "versionId": version_id, "businessUnitId": version["business_unit_id"],
                "uniqueByTitle": False,
            })
        self.db.commit()
        return self.list_risk_items(project_id, version_id)

    # ---- prototypes -------------------------------------------------------

    def get_version_prototype(self, version_id):
        row = self.db.execute("SELECT * FROM versions WHERE id = ?", (version_id,)).fetchone()
        if not row or not row["prototype_html"]:
            return None
        meta = _parse_dict(row["prototype_meta_json"] or "{}")
        screens = [item for item in (meta.get("screens") or []) if isinstance(item, str) and item.strip()]
        screen_models = [
            item for item in (meta.get("screenModels") or []) if isinstance(item, dict) and "type" in item
        ]
        return {
            "versionId": version_id, "html": row["prototype_html"], "screens": screens,
            "screenModels": screen_models, "generatedAt": row["prototype_generated_at"] or "",
        }

    def get_requirement_prototype_screens(self, requirement_id):
        row = self.db.execute(
            "SELECT version_id, prototype_meta_json FROM requirements WHERE id = ?", (requirement_id,)
        ).fetchone()
        if row and row["version_id"]:
            version_prototype = self.get_version_prototype(row["version_id"])
            if version_prototype and version_prototype.get("screens"):
                return version_prototype["screens"]
        meta = _parse_dict((row["prototype_meta_json"] if row else None) or "{}")
        return [item for item in (meta.get("screens") or []) if isinstance(item, str) and item.strip()]

    def list_prototype_summaries(self, project_id=None, version_label=None):
        rows = self.db.execute(
            "SELECT v.id AS version_id, v.project_id, p.name AS project_name, v.label, v.prototype_generated_at, v.prototype_meta_json, "
            "(SELECT r.id FROM requirements r WHERE r.project_id = v.project_id AND r.version_id = v.id ORDER BY r.created_at ASC, r.rowid ASC LIMIT 1) AS requirement_id, "
            "(SELECT COUNT(*) FROM requirement_points rp JOIN requirements r ON r.id = rp.requirement_id WHERE r.project_id = v.project_id AND r.version_id = v.id) AS point_count "
            "FROM versions v JOIN projects p ON p.id = v.project_id WHERE v.prototype_html <> '' "
            "AND (? IS NULL OR v.project_id = ?) AND (? IS NULL OR v.label = ?) "
            "ORDER BY v.prototype_generated_at DESC, v.rowid DESC",
            (project_id or None, project_id or None, version_label or None, version_label or None),
        ).fetchall()
        result = []
        for row in rows:
            if not row["requirement_id"]:
                continue
            try:
                meta = json.loads(row["prototype_meta_json"] or "{}")
                screen_count = len(meta.get("screens") or []) if isinstance(meta.get("screens"), list) else 0
            except Exception:
                screen_count = 0
            result.append({
                "id": row["requirement_id"], "projectId": row["project_id"], "projectName": row["project_name"],
                "requirementTitle": f"版本 {row['label']} 原型", "versionLabel": row["label"],
                "generatedAt": row["prototype_generated_at"], "screenCount": screen_count,
                "pointCount": row["point_count"],
            })
        return result

    def generate_version_prototype(self, project_id, version_id):
        versions = self.versions_list(project_id)
        version = next((item for item in versions if item.get("id") == version_id), None) or next(
            (item for item in versions if item.get("isCurrent")), None
        ) or (versions[0] if versions else None)
        if not version:
            raise ValueError("当前项目还没有版本")
        requirements = [item for item in self.requirements_list(project_id) if item.get("versionLabel") == version.get("label")]
        if not requirements:
            raise ValueError("当前版本还没有需求，无法生成原型")
        self.generate_requirement_prototype(requirements[0]["id"])
        return self.get_version_prototype(version["id"])

    def prd_screenshot_plan(self, project_id, version_id):
        version = next((item for item in self.versions_list(project_id) if item["id"] == version_id), None)
        if not version:
            raise ValueError("版本不存在")
        requirements = [item for item in self.requirements_list(project_id) if item.get("versionLabel") == version["label"]]
        prototype = self.get_version_prototype(version_id)
        if (not prototype or not prototype.get("html") or "interactive-prototype-v2" not in (prototype.get("html") or "")) and requirements:
            self.generate_requirement_prototype(requirements[0]["id"])
            prototype = self.get_version_prototype(version_id)
        html = (prototype or {}).get("html") or ""
        html = re.sub(r'<style id="prototype-annotation-style">[\s\S]*?</style>', "", html)
        html = re.sub(r'<aside id="prototype-annotation-panel"[\s\S]*?</aside>', "", html)
        html = re.sub(r'<script id="prototype-annotation-data"[\s\S]*?</script>', "", html)
        html = re.sub(r'<script id="prototype-annotation-runtime">[\s\S]*?</script>', "", html)
        html = re.sub(r"\n\s*</body>", "\n</body>", html)
        return {
            "versionLabel": version["label"], "prototypeHtml": html,
            "requirements": [{"id": item["id"], "title": item["title"]} for item in requirements],
            "screenModels": (prototype or {}).get("screenModels") or [],
            "outputSubdir": f"files/prd-screenshots/{version_id}",
        }

    def prd_screenshot_finalize(self, project_id, version_id, workspace_path, captured):
        version = next((item for item in self.versions_list(project_id) if item["id"] == version_id), None)
        if not version:
            raise ValueError("版本不存在")
        requirements = [item for item in self.requirements_list(project_id) if item.get("versionLabel") == version["label"]]
        prototype = self.get_version_prototype(version_id) or {}
        screen_models = prototype.get("screenModels") or []
        used = set()
        screenshots = []
        for shot in (captured or [])[:12]:
            title = shot.get("screenTitle") or ""
            file_name = shot.get("fileName") or ""
            screen_model = next((screen for screen in screen_models if screen.get("title") == title and screen.get("id") not in used), None)
            if screen_model:
                used.add(screen_model.get("id"))
            mapped = next((item for item in requirements if item["id"] == (screen_model or {}).get("requirementId")), None)
            file_path = f"files/prd-screenshots/{version_id}/{version_id}-{file_name}"
            screenshots.append({
                "id": f"{version_id}-{file_name}",
                "requirementId": (mapped or {}).get("id") or (screen_model or {}).get("requirementId") or (requirements[0]["id"] if requirements else version_id),
                "requirementTitle": (mapped or {}).get("title") or (screen_model or {}).get("requirementTitle") or f"版本 {version['label']} 原型",
                "screenTitle": title, "filePath": file_path, "capturedAt": shot.get("capturedAt") or iso_now(),
            })
        self.save_prd_screenshots(project_id, version_id, screenshots)
        return screenshots

    @staticmethod
    def _merge_prototype_screens(*groups):
        merged = []
        has_login = False
        for group in groups:
            for screen in group:
                if screen.get("type") == "login":
                    if has_login:
                        continue
                    has_login = True
                merged.append({**screen, "id": f"screen-{len(merged) + 1}"})
        return [{**screen, "id": f"screen-{index + 1}"} for index, screen in enumerate(merged)]

    def _sync_requirement_prototype_document(self, requirement_id, screens_override=None):
        detail = self.get_requirement_detail(requirement_id)
        meta_row = self.db.execute(
            "SELECT project_id, version_id, business_unit_id, prototype_meta_json, prototype_generated_at "
            "FROM requirements WHERE id = ?", (requirement_id,)
        ).fetchone()
        meta = _parse_dict((meta_row["prototype_meta_json"] if meta_row else None) or "{}")
        stored_screens = [item for item in (meta.get("screens") or []) if isinstance(item, str) and item.strip()]
        screens = screens_override if screens_override else stored_screens
        flows = detail.get("designFlows") or []
        if not flows:
            flows = [item.strip() for item in re.split(r"→|\r?\n", detail.get("designFlow") or "") if item.strip()]
        generated_at = detail.get("prototypeGeneratedAt") or ""
        lines = [
            f"# 需求原型：{detail.get('title', '')}", "",
            f"> 需求 {str(detail.get('id', '')).upper()} · {detail.get('versionLabel', '')}"
            + (f" · 原型生成于 {_format_zh_datetime(generated_at)}" if generated_at else ""),
            "", "## 页面清单", "",
        ]
        if screens:
            lines.extend(f"- {screen}" for screen in screens)
        elif detail.get("prototypePages"):
            lines.extend(
                f"- **{page.get('title', '')}**：{page.get('description') or '暂无说明'}"
                for page in detail["prototypePages"]
            )
        else:
            lines.append("- 暂无页面")
        if flows:
            lines.extend(["", "## 关键流程", ""])
            lines.extend(f"{index}. {flow}" for index, flow in enumerate(flows, 1))
        if detail.get("designLogic"):
            lines.extend(["", "## 设计逻辑", "", detail["designLogic"]])
        if not detail.get("prototypeHtml") and not screens and detail.get("prototypeDraft"):
            lines.extend(["", "## 原型草稿", "", detail["prototypeDraft"]])
        version_id = (meta_row["version_id"] if meta_row else None) or None
        if not version_id:
            version = self.db.execute(
                "SELECT id FROM versions WHERE project_id = ? AND label = ? ORDER BY rowid DESC LIMIT 1",
                (detail.get("projectId"), detail.get("versionLabel")),
            ).fetchone()
            version_id = version["id"] if version else None
        return self._upsert_generated_document(detail.get("projectId"), {
            "type": "原型", "title": f"需求原型：{detail.get('title', '')}", "content": "\n".join(lines),
            "status": "草稿", "versionId": version_id,
            "businessUnitId": (meta_row["business_unit_id"] if meta_row else None) or detail.get("businessUnitId") or None,
            "uniqueByTitle": True,
        })

    def generate_requirement_prototype(self, requirement_id, options=None):
        options = options or {}
        detail = self.get_requirement_detail(requirement_id)
        versions = self.versions_list(detail.get("projectId"))
        version = None
        if detail.get("versionId"):
            version = next((item for item in versions if item.get("id") == detail["versionId"]), None)
        if version is None:
            version = next((item for item in versions if item.get("label") == detail.get("versionLabel")), None)
        if not version:
            raise ValueError("需求所属版本不存在")
        scoped_repositories = [
            item for item in self._repository_views(detail.get("projectId"), version.get("businessUnitId"))
            if item.get("enabled") and item.get("index")
        ]
        aggregated = intelligence.aggregate_design_profile(scoped_repositories)
        requirement_text = " ".join([
            detail.get("title") or "", detail.get("summary") or "", detail.get("designLogic") or "",
            detail.get("designNote") or "", " ".join(detail.get("designFlows") or []),
            " ".join(f"{point.get('title', '')} {point.get('detail', '')}" for point in detail.get("points") or []),
        ])
        references = intelligence.build_prototype_references(requirement_text, scoped_repositories, 3)
        design_context = {
            "framework": next((item.get("framework") for item in aggregated["sources"] if item.get("framework")), None),
            "uiLibrary": next((item.get("uiLibrary") for item in aggregated["sources"] if item.get("uiLibrary")), None),
            "brandColor": aggregated["profile"].get("primaryColor"), "profile": aggregated["profile"],
            "references": references, "sourceRepositories": aggregated["sources"],
        }
        version_requirements = [
            item for item in self.requirements_list(detail.get("projectId"))
            if ((item.get("versionId") == version["id"]) if item.get("versionId") else (item.get("versionLabel") == version["label"]))
        ]
        version_details = [self.get_requirement_detail(item["id"]) for item in version_requirements]
        existing = self.get_version_prototype(version["id"])
        incremental = options.get("incremental") is True
        if incremental and existing and existing.get("html") and existing.get("screenModels"):
            own_screens = prototype_generator.generate_requirement_screens(detail, False)
            other_screens = [
                screen for screen in existing["screenModels"] if screen.get("requirementId") != requirement_id
            ]
            screens = self._merge_prototype_screens(other_screens, own_screens)
        else:
            groups = [prototype_generator.generate_requirement_screens(item, False) for item in version_details]
            screens = self._merge_prototype_screens(*groups)
            if not screens and version_details:
                screens = prototype_generator.generate_requirement_screens(version_details[0], True)
        if not screens:
            screens = prototype_generator.generate_requirement_screens(detail, True)
        project_row = self.db.execute(
            "SELECT name FROM projects WHERE id = ?", (detail.get("projectId"),)
        ).fetchone()
        approval_detail = {
            **detail, "title": f"{version['label']} 版本原型",
            "projectName": (project_row["name"] if project_row else "") or "",
            "versionLabel": version["label"],
            "summary": ("、".join(item.get("title") or "" for item in version_details))[:300] or detail.get("summary") or "",
            "designLogic": ("；".join(item.get("designLogic") for item in version_details if item.get("designLogic")))[:1000],
            "designFlows": [flow for item in version_details for flow in item.get("designFlows") or []],
            "designFlow": "；".join(item.get("designFlow") for item in version_details if item.get("designFlow")),
        }
        generated = prototype_generator.render_prototype_from_screens(
            screens, f"{version['label']} 版本原型", approval_detail, design_context
        )
        annotations_enabled = self._setting(f"prototype_annotations:{detail.get('projectId')}") == "1"
        final_html = generated["html"]
        if annotations_enabled:
            notes = prototype_annotations.build_version_prototype_annotations(
                screens, version_details, self.get_prd(detail.get("projectId"), version["id"])
            )
            final_html = prototype_annotations.inject_prototype_annotations(final_html, notes)
        meta = {
            "screens": generated["screens"], "screenModels": screens,
            "requirementIds": [item["id"] for item in version_requirements],
            "mode": "incremental" if incremental else "full", "devices": ["pc", "mobile"],
            "annotationsEnabled": annotations_enabled, "design": generated["design"],
        }
        self.db.execute(
            "UPDATE versions SET prototype_html = ?, prototype_meta_json = ?, prototype_generated_at = ? WHERE id = ?",
            (final_html, _json_compact(meta), generated["generatedAt"], version["id"]),
        )
        design = generated.get("design") or {}
        source_repositories = design.get("sourceRepositories") or []
        design_note = (
            f"；已参考 {'、'.join(item.get('name', '') for item in source_repositories)} 的前端风格并完成 "
            f"{len(design.get('iterations') or [])} 轮自检迭代（{design.get('finalScore')} 分）"
        ) if source_repositories else ""
        self._insert_requirement_history(
            requirement_id, "原型",
            ("在版本原型基础上新增当前需求的原型页面，不覆盖其他需求的设计范围" if incremental
             else f"生成版本 {version['label']} 版本级原型，聚合全部需求的设计范围") + design_note,
        )
        for item in version_requirements:
            self._sync_requirement_prototype_document(item["id"], generated["screens"])
        self.db.commit()
        return self.get_requirement_detail(requirement_id)
