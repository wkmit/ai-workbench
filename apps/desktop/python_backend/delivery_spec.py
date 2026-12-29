"""Deterministic delivery-center core, ported from the Electron main process.

This module is a dependency-free (stdlib only) Python port of the deterministic
parts of ``apps/desktop/src/main/deliverySpec.ts`` and ``deliveryReview.ts``,
plus the pure template helpers from ``deliveryTemplates.ts`` and the inline
Markdown helpers from ``src/shared/markdownOutline.ts``.  Model calls are *not*
made here; the functions only build prompts, parse model output, validate
drafts, assemble context and persist confirmations / semantic reviews.

Conventions
-----------
* Python functions use ``snake_case``; every returned mapping uses the exact
  camelCase keys of the TypeScript ``shared/types.ts`` interfaces so results
  can be serialized to JSON and handed to the Electron renderer unchanged.
* The first argument of DB helpers is a plain ``sqlite3.Connection`` whose
  ``row_factory`` is ``sqlite3.Row`` (the sidecar connection).  The caller owns
  the connection and its transactions; helpers commit only when they write a
  setting (``confirm_delivery_artifact``, ``save_semantic_review``).
* Errors mirror the TypeScript messages and are raised as ``ValueError``
  (``KeyError`` is never used for domain errors).
* Timestamps are ISO-8601 UTC strings with milliseconds, like
  ``new Date().toISOString()``.

Public API (see ``__all__``)
----------------------------
Templates      : ``list_delivery_templates``, ``get_active_delivery_template``,
                 ``get_effective_brp_template``, ``normalize_template_heading``,
                 ``is_optional_template_heading``, ``is_screenshot_template_section``
Structure      : ``extract_markdown_headings``, ``strip_markdown_inline``,
                 ``slugify_heading``, ``requirements_for_version``,
                 ``structured_fields_from_markdown``,
                 ``parse_brp_structured_sections``
Validation     : ``validate_source_references``, ``validate_brp``,
                 ``validate_prd``, ``validate_prototype``, ``summarize_issues``
Confirmations  : ``delivery_artifact_digest``, ``get_delivery_confirmation_evidence``,
                 ``get_delivery_overview``, ``confirm_delivery_artifact``
Context/drafts : ``build_generation_context``, ``build_local_brp_draft``,
                 ``build_local_prd_draft``, ``build_brp_messages``,
                 ``build_prd_messages``, ``parse_model_prd``,
                 ``preflight_brp_draft``, ``preflight_prd_draft``,
                 ``strip_model_markdown_fence``, ``delivery_model_summary``,
                 ``clean_plain_text``
Semantic review: ``empty_delivery_review``, ``build_semantic_review_messages``,
                 ``parse_semantic_review_result``, ``save_semantic_review``,
                 ``read_semantic_review``
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import json
import re
import sqlite3
from typing import Any, Iterable, Mapping

try:  # imported as a package module
    from .delivery_default_template import (
        DEFAULT_DELIVERY_TEMPLATE_ID,
        build_default_delivery_template,
        is_default_delivery_template,
    )
    from .project_intelligence import (
        describe_existing_feature_match,
        make_existing_functionality_snapshot,
        match_existing_features,
        repository_scope_label,
        to_existing_functionality_repository,
    )
except ImportError:  # imported as a top-level module (sidecar layout)
    from delivery_default_template import (
        DEFAULT_DELIVERY_TEMPLATE_ID,
        build_default_delivery_template,
        is_default_delivery_template,
    )
    from project_intelligence import (
        describe_existing_feature_match,
        make_existing_functionality_snapshot,
        match_existing_features,
        repository_scope_label,
        to_existing_functionality_repository,
    )

__all__ = [
    # templates
    "list_delivery_templates",
    "get_active_delivery_template",
    "get_effective_brp_template",
    "normalize_template_heading",
    "is_optional_template_heading",
    "is_screenshot_template_section",
    "is_default_delivery_template",
    # markdown / structure
    "extract_markdown_headings",
    "strip_markdown_inline",
    "slugify_heading",
    "requirements_for_version",
    "structured_fields_from_markdown",
    "parse_brp_structured_sections",
    # validation
    "validate_source_references",
    "validate_brp",
    "validate_prd",
    "validate_prototype",
    "summarize_issues",
    # confirmation / overview
    "delivery_artifact_digest",
    "get_delivery_confirmation_evidence",
    "get_delivery_overview",
    "confirm_delivery_artifact",
    # context / drafts / prompts
    "build_generation_context",
    "build_brp_messages",
    "build_prd_messages",
    "build_local_brp_draft",
    "build_local_prd_draft",
    "parse_model_prd",
    "preflight_brp_draft",
    "preflight_prd_draft",
    "strip_model_markdown_fence",
    "delivery_model_summary",
    "clean_plain_text",
    # semantic review
    "empty_delivery_review",
    "build_semantic_review_messages",
    "parse_semantic_review_result",
    "save_semantic_review",
    "read_semantic_review",
]

DELIVERY_KINDS = ("brp", "prototype", "prd")
UNSCHEDULED_VERSION_ID = "unscheduled"
_MISSING = object()


# ---------------------------------------------------------------------------
# Small JS-compatible helpers
# ---------------------------------------------------------------------------

def _iso_now() -> str:
    """Return ``new Date().toISOString()`` equivalent (UTC, milliseconds)."""
    return _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _js_trim(value: Any) -> str:
    """``String.prototype.trim`` approximation (also removes BOM)."""
    return str(value if value is not None else "").strip("\ufeff \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000")


def _js_number(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _js_to_string(value: Any, *, missing: bool = False) -> str:
    """Very small ``String(value)`` subset for model-output coercion."""
    if missing:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _js_number(value)
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return ",".join("" if item is None else _js_to_string(item) for item in value)
    if isinstance(value, dict):
        return "[object Object]"
    return str(value)


def _template_str(value: Any, *, missing: bool = False) -> str:
    """Stringification used inside JS template literals (missing -> undefined)."""
    if missing:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _js_number(value)
    return str(value)


def _safe_json_array(value: Any) -> list[str]:
    if not value:
        return []
    try:
        parsed = json.loads(value)
    except Exception:
        return []
    return [item for item in parsed if isinstance(item, str)] if isinstance(parsed, list) else []


def _safe_json_value_array(value: Any) -> list[Any]:
    if not value:
        return []
    try:
        parsed = json.loads(value)
    except Exception:
        return []
    return parsed if isinstance(parsed, list) else []


def _safe_json_value(value: Any) -> Any:
    if not value:
        return None
    try:
        return json.loads(value)
    except Exception:
        return None


def _dump_json(value: Any) -> str:
    """Serialize like ``JSON.stringify`` (no whitespace, non-ASCII preserved)."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _row_get(row: Any, key: str, default: Any = None) -> Any:
    """Read a column that may be absent on an older / minimal schema."""
    try:
        keys = row.keys()
    except AttributeError:
        if isinstance(row, Mapping):
            return row.get(key, default)
        return default
    if key in keys:
        return row[key]
    return default


# ---------------------------------------------------------------------------
# markdownOutline.ts (inline helpers + heading extraction)
# ---------------------------------------------------------------------------

def strip_markdown_inline(value: str) -> str:
    """Remove inline Markdown syntax so heading labels and anchors are plain text."""
    text = str(value or "")
    text = re.sub(r"!\[([^\]]*)\]\([^)]*\)", lambda m: m.group(1), text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", lambda m: m.group(1), text)
    text = re.sub(r"`([^`]+)`", lambda m: m.group(1), text)
    text = re.sub(r"\*\*([^*]+)\*\*", lambda m: m.group(1), text)
    text = re.sub(r"__([^_]+)__", lambda m: m.group(1), text)
    text = re.sub(r"~~([^~]+)~~", lambda m: m.group(1), text)
    text = re.sub(r"\*([^*]+)\*", lambda m: m.group(1), text)
    text = re.sub(r"_([^_]+)_", lambda m: m.group(1), text)
    text = text.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"')
    return _js_trim(text)


_SLUG_STRIP = set("`~!@#$%^&*()+=<>?,.;:'\"[]{}|\\/，。；：？！、（）【】《》“”‘’")


def slugify_heading(text: str) -> str:
    """Generate a readable, Unicode-friendly anchor base (stable across previews/exports)."""
    base = strip_markdown_inline(text).lower()
    base = "".join(ch for ch in base if ch not in _SLUG_STRIP)
    base = re.sub(r"\s+", "-", base)
    base = re.sub(r"-+", "-", base)
    base = re.sub(r"^-|-$", "", base)
    return base or "section"


_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_FENCE_RE = re.compile(r"^(`{3,}|~{3,})")


def extract_markdown_headings(markdown: str, id_prefix: str = "", max_level: int = 4) -> list[dict[str, Any]]:
    """Extract the same heading ids used by MarkdownContent and export renderers."""
    headings: list[dict[str, Any]] = []
    counts: dict[str, int] = {}
    fence: str | None = None
    for line in str(markdown or "").replace("\r\n", "\n").split("\n"):
        trimmed = line.strip()
        fence_match = _FENCE_RE.match(trimmed)
        if fence_match:
            marker = fence_match.group(1)[0]
            if not fence:
                fence = marker
            elif fence == marker:
                fence = None
            continue
        if fence:
            continue
        match = _HEADING_RE.match(line)
        if not match:
            continue
        level = len(match.group(1))
        if level > max_level:
            continue
        text = strip_markdown_inline(match.group(2))
        if not text:
            continue
        base = slugify_heading(text)
        seen = counts.get(base, 0) + 1
        counts[base] = seen
        headings.append({"id": f"{id_prefix}{base}{'-' + str(seen) if seen > 1 else ''}", "text": text, "level": level})
    return headings


def _heading_texts(markdown: str) -> list[str]:
    return [heading["text"] for heading in extract_markdown_headings(markdown, "", 4)]


# ---------------------------------------------------------------------------
# deliveryTemplates.ts (pure helpers + settings-backed library reads)
# ---------------------------------------------------------------------------

def _decode_entities(value: str) -> str:
    text = value
    text = text.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&#39;", "'")
    return re.sub(r"&#(\d+);", lambda m: chr(int(m.group(1))), text)


def _strip_tags(value: str) -> str:
    return _js_trim(re.sub(r"\s+", " ", _decode_entities(re.sub(r"<[^>]+>", " ", str(value or "")))))


_TEMPLATE_NUMBER_PREFIX = re.compile(r"^[\s\u3000]*(?:[0-9]+(?:\.[0-9]+)*|[一二三四五六七八九十百]+)[、.．)）:：\s\u3000]*")
_TEMPLATE_STRIP_RE = re.compile(r"[\s\u3000:：、，,。.;；!！?？()（）【】\[\]《》<>_\-—/\\|·]")


def normalize_template_heading(value: str) -> str:
    """Normalize heading numbering / punctuation for template comparisons."""
    cleaned = _strip_tags(str(value or ""))
    cleaned = _TEMPLATE_NUMBER_PREFIX.sub("", cleaned, count=1)
    cleaned = _TEMPLATE_STRIP_RE.sub("", cleaned)
    return cleaned.lower()


_OPTIONAL_HEADING_RE = re.compile(r"背景|问题|现状|目标|收益|价值|范围|边界|不做|排除|角色|干系人|场景|权限|流程|旅程|非功能|性能|可用性|安全|审计|兼容|数据|接口|集成|依赖|风险|发布|上线|追溯|矩阵|术语|附录|修订|版本记录|目录|截图|原型图|界面预览|原型附录")


def is_optional_template_heading(title: str) -> bool:
    """Common skeleton sections that may be empty or irrelevant for a small version change."""
    return bool(_OPTIONAL_HEADING_RE.search(_strip_tags(str(title or ""))))


_SCREENSHOT_SECTION_RE = re.compile(r"截图|原型预览|界面预览|原型附录|screen\s*shot|screenshot", re.IGNORECASE)


def is_screenshot_template_section(title: str) -> bool:
    return bool(_SCREENSHOT_SECTION_RE.search(_strip_tags(str(title or ""))))


def _templates_key(project_id: str) -> str:
    return f"delivery_templates:{project_id}"


def list_delivery_templates(db: sqlite3.Connection, project_id: str) -> list[dict[str, Any]]:
    """Read project templates from the settings table, filling ``required`` defaults.

    Mirrors ``listDeliveryTemplates``: malformed storage resolves to ``[]``;
    sections without an explicit ``required`` flag become optional based on
    their title.  When no stored PRD template is active, the single system
    initialized template is appended as active.
    """
    try:
        raw = _get_setting(db, _templates_key(project_id))
        parsed = json.loads(raw) if raw else []
        if not isinstance(parsed, list):
            parsed = []
        templates: list[dict[str, Any]] = []
        for template in parsed:
            if not isinstance(template, dict):
                return []
            mapped = dict(template)
            sections: list[dict[str, Any]] = []
            for section in template.get("sections") or []:
                if not isinstance(section, dict):
                    continue
                sec = dict(section)
                if "required" not in section:
                    sec["required"] = not is_optional_template_heading(str(section.get("title") or ""))
                sections.append(sec)
            mapped["sections"] = sections
            templates.append(mapped)
    except Exception:
        templates = []
    if not any(
        isinstance(item, dict) and item.get("id") == DEFAULT_DELIVERY_TEMPLATE_ID
        for item in templates
    ) and not any(
        isinstance(item, dict)
        and item.get("kind") == "prd"
        and item.get("status") == "active"
        for item in templates
    ):
        templates.append(build_default_delivery_template())
    return templates


def get_active_delivery_template(db: sqlite3.Connection, project_id: str, kind: str) -> dict[str, Any] | None:
    """Return the active template for ``kind`` (``'brp'`` / ``'prd'``), or None."""
    for template in list_delivery_templates(db, project_id):
        if template.get("kind") == kind and template.get("status") == "active":
            return template
    return None


def get_effective_brp_template(db: sqlite3.Connection, project_id: str) -> dict[str, Any] | None:
    """Active BRP template, else the active PRD template without screenshot sections.

    BRP and PRD share the personal format.  A PRD-derived BRP template is named
    ``沿用 PRD 格式 · <name>`` and gets id ``<id>:as-brp`` exactly like the TS
    helper, so generated prompts / stored metadata stay comparable.
    """
    direct = get_active_delivery_template(db, project_id, "brp")
    base = direct or get_active_delivery_template(db, project_id, "prd")
    if not base:
        return None
    sections = [section for section in base.get("sections") or [] if not is_screenshot_template_section(str(section.get("title") or ""))]
    if not sections:
        return None
    if direct and len(sections) == len(direct.get("sections") or []):
        return direct
    result = dict(base)
    result.update({
        "id": direct.get("id") if direct else f"{base.get('id')}:as-brp",
        "kind": "brp",
        "name": direct.get("name") if direct else f"沿用 PRD 格式 · {base.get('name')}",
        "sections": sections,
    })
    return result


def _template_missing_sections(titles: Iterable[str], template: Mapping[str, Any]) -> list[str]:
    normalized_titles = [normalized for normalized in (normalize_template_heading(str(title or "")) for title in titles) if normalized]
    missing: list[str] = []
    for section in template.get("sections") or []:
        if section.get("required") is False:
            continue
        normalized = section.get("normalized")
        if not isinstance(normalized, str) or not normalized:
            normalized = normalize_template_heading(str(section.get("title") or ""))
        if any(title == normalized or normalized in title or title in normalized for title in normalized_titles):
            continue
        missing.append(str(section.get("title") or ""))
    return missing


def _template_missing_outline(text: str, template: Mapping[str, Any] | None) -> list[str]:
    """Generic sub-sections the draft is nudged (warning only) to cover."""
    if not template:
        return []
    plain = re.sub(r"^#{1,6}\s*", "", str(text or ""), flags=re.MULTILINE)
    haystack = normalize_template_heading(plain)
    missing: list[str] = []
    for item in template.get("outline") or []:
        if not isinstance(item, Mapping):
            continue
        label = str(item.get("label") or "").strip()
        if not label:
            continue
        normalized = normalize_template_heading(label)
        if normalized and normalized not in haystack:
            missing.append(label)
    return missing


# ---------------------------------------------------------------------------
# Rules / issue constructors and required-section groups
# ---------------------------------------------------------------------------

# Default structure (also used when no template record is available): the
# initialized template's four top-level chapters.  Sub-sections, table layouts
# and pure-text rules are enforced through prompts, the skill and warnings.
_DEFAULT_REQUIRED_SECTIONS = [
    {"key": "scope", "label": "适用范围", "pattern": re.compile(r"适用范围")},
    {"key": "background", "label": "业务背景", "pattern": re.compile(r"业务背景|背景")},
    {"key": "constraints", "label": "限制条件", "pattern": re.compile(r"限制条件|约束|边界|不做|限制")},
    {"key": "implementation", "label": "需求实现", "pattern": re.compile(r"需求实现|功能需求|需求说明")},
]

_REQUIRED_BRP_SECTIONS = [dict(section) for section in _DEFAULT_REQUIRED_SECTIONS]

_REQUIRED_PRD_SECTIONS = [dict(section) for section in _DEFAULT_REQUIRED_SECTIONS]


def _issue(issue_id: str, severity: str, message: str) -> dict[str, str]:
    return {"id": issue_id, "severity": severity, "message": message}


def _missing_sections(titles: Iterable[str], groups: list[dict[str, Any]]) -> list[dict[str, str]]:
    title_list = list(titles)
    return [
        {"key": group["key"], "label": group["label"]}
        for group in groups
        if not any(group["pattern"].search(title) for title in title_list)
    ]


def _count_todo_markdown(markdown: str) -> int:
    return len(re.findall(r"\[TODO[^\]]*\]|【待确认】|\[待确认\]", markdown))


def summarize_issues(issues: Iterable[Mapping[str, Any]]) -> dict[str, int]:
    """Count deterministic ``block`` / ``warn`` issues."""
    items = list(issues)
    return {
        "blockers": sum(1 for item in items if item.get("severity") == "block"),
        "warnings": sum(1 for item in items if item.get("severity") == "warn"),
    }


# ---------------------------------------------------------------------------
# DB-backed read helpers (sqlite3.Connection, row_factory=sqlite3.Row)
# ---------------------------------------------------------------------------

def _get_setting(db: sqlite3.Connection, key: str) -> str | None:
    row = db.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row is not None else None


def _set_setting(db: sqlite3.Connection, key: str, value: str) -> None:
    db.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )
    db.commit()


def _project_summary(row: Any) -> dict[str, Any]:
    summary: dict[str, Any] = {
        "id": row["id"],
        "name": row["name"],
        "short": row["short_name"],
        "summary": row["summary"],
        "stage": row["stage"],
        "progress": row["progress"],
        "color": row["color"],
    }
    current = _row_get(row, "current_version_id") or ""
    if current:
        summary["currentVersionId"] = current
    return summary


def _get_project(db: sqlite3.Connection) -> dict[str, Any]:
    current_id = _get_setting(db, "current_project_id")
    row = None
    if current_id:
        row = db.execute("SELECT * FROM projects WHERE id = ?", (current_id,)).fetchone()
    if row is None:
        row = db.execute("SELECT * FROM projects ORDER BY created_at ASC, rowid ASC LIMIT 1").fetchone()
    if row is None:
        raise ValueError("工作空间还没有项目")
    return _project_summary(row)


def _normalize_release_status(status: str, release_status: Any) -> str:
    release = str(release_status or "").strip()
    if release and release != "未上线":
        return release
    if status in ("已上线", "开发中", "未上线"):
        return status
    if status == "已归档":
        return "已上线"
    return release or "未上线"


def _natural_label_key(label: str) -> list[tuple[int, Any]]:
    """Approximate ``localeCompare(..., { numeric: true })`` sort key."""
    chunks = re.split(r"(\d+)", label or "")
    return [(0, int(chunk)) if chunk.isdigit() else (1, chunk) for chunk in chunks if chunk]


def _version_summary(row: Any, current_id: str | None) -> dict[str, Any]:
    status = row["status"] or ""
    return {
        "id": row["id"],
        "projectId": row["project_id"],
        "businessUnitId": row["business_unit_id"],
        "label": row["label"],
        "date": row["date"],
        "summary": row["summary"],
        "status": status,
        "releaseStatus": _normalize_release_status(status, _row_get(row, "release_status")),
        "isCurrent": row["id"] == current_id,
    }


def _list_versions(db: sqlite3.Connection, project_id: str) -> list[dict[str, Any]]:
    project = db.execute("SELECT current_version_id FROM projects WHERE id = ?", (project_id,)).fetchone()
    current_id = project["current_version_id"] if project is not None else None
    rows = db.execute("SELECT * FROM versions WHERE project_id = ?", (project_id,)).fetchall()
    current_rows = [row for row in rows if row["id"] == current_id]
    others = [row for row in rows if row["id"] != current_id]
    others_sorted = sorted(others, key=lambda row: _natural_label_key(row["label"] or ""), reverse=True)
    return [_version_summary(row, current_id) for row in [*current_rows, *others_sorted]]


def _list_business_units(db: sqlite3.Connection, project_id: str) -> list[dict[str, Any]]:
    rows = db.execute("SELECT * FROM business_units WHERE project_id = ? ORDER BY rowid ASC", (project_id,)).fetchall()
    version_rows = db.execute("SELECT business_unit_id FROM versions WHERE project_id = ?", (project_id,)).fetchall()
    counts: dict[str, int] = {}
    for item in version_rows:
        unit_id = item["business_unit_id"]
        counts[unit_id] = counts.get(unit_id, 0) + 1
    return [{
        "id": row["id"],
        "projectId": row["project_id"],
        "name": row["name"],
        "description": row["description"],
        "owner": row["owner"],
        "status": row["status"],
        "versionCount": counts.get(row["id"], 0),
    } for row in rows]


def _list_requirements(db: sqlite3.Connection, project_id: str) -> list[dict[str, Any]]:
    rows = db.execute("SELECT * FROM requirements WHERE project_id = ? ORDER BY created_at ASC", (project_id,)).fetchall()
    points = db.execute(
        "SELECT rp.requirement_id, rp.version_id FROM requirement_points rp "
        "JOIN requirements r ON r.id = rp.requirement_id WHERE r.project_id = ?",
        (project_id,),
    ).fetchall()
    point_versions: dict[str, list[str]] = {}
    point_counts: dict[str, int] = {}
    for point in points:
        requirement_id = point["requirement_id"]
        point_counts[requirement_id] = point_counts.get(requirement_id, 0) + 1
        version_id = point["version_id"]
        if version_id:
            versions = point_versions.setdefault(requirement_id, [])
            if version_id not in versions:
                versions.append(version_id)
    result: list[dict[str, Any]] = []
    for row in rows:
        item: dict[str, Any] = {"id": row["id"]}
        requirement_no = _row_get(row, "requirement_no") or ""
        if requirement_no:
            item["requirementNo"] = requirement_no
        item["projectId"] = row["project_id"]
        item["title"] = row["title"]
        item["summary"] = row["summary"]
        version_id = _row_get(row, "version_id") or ""
        if version_id:
            item["versionId"] = version_id
        item["versionLabel"] = row["version_label"]
        item["priority"] = row["priority"]
        item["refineStatus"] = row["refine_status"]
        item["deliveryStatus"] = row["delivery_status"]
        item["designStatus"] = _row_get(row, "design_status") or "待确认"
        item["pointVersionIds"] = point_versions.get(row["id"], [])
        item["pointCount"] = point_counts.get(row["id"], 0)
        result.append(item)
    return result


def _safe_requirement_history(db: sqlite3.Connection, requirement_id: str) -> list[Any]:
    try:
        return db.execute(
            "SELECT * FROM requirement_history WHERE requirement_id = ? ORDER BY created_at DESC, rowid DESC",
            (requirement_id,),
        ).fetchall()
    except sqlite3.OperationalError:
        return []


def _get_requirement_detail(db: sqlite3.Connection, requirement_id: str) -> dict[str, Any]:
    """Port of ``WorkspaceDatabase.getRequirementDetail`` (camelCase dict)."""
    row = db.execute("SELECT * FROM requirements WHERE id = ?", (requirement_id,)).fetchone()
    if row is None:
        raise ValueError("需求不存在")
    points = db.execute(
        "SELECT * FROM requirement_points WHERE requirement_id = ? ORDER BY position ASC, rowid ASC",
        (requirement_id,),
    ).fetchall()
    document_ids = [item["document_id"] for item in db.execute(
        "SELECT document_id FROM requirement_documents WHERE requirement_id = ?", (requirement_id,)
    ).fetchall()]
    history = _safe_requirement_history(db, requirement_id)
    versions = _list_versions(db, row["project_id"])
    labels = {item["id"]: item["label"] for item in versions}
    version_prototype = None
    requirement_version = _row_get(row, "version_id") or ""
    if requirement_version:
        version_prototype = db.execute("SELECT * FROM versions WHERE id = ?", (requirement_version,)).fetchone()
    prototype_design = None
    if version_prototype is not None:
        meta = _safe_json_value(_row_get(version_prototype, "prototype_meta_json")) or {}
        if isinstance(meta, dict):
            prototype_design = meta.get("design")

    point_items: list[dict[str, Any]] = []
    for point in points:
        raw_history = _safe_json_value_array(_row_get(point, "version_history_json"))
        version_history: list[dict[str, str]] = []
        for entry in raw_history:
            if not isinstance(entry, dict):
                continue
            version_history.append({
                "at": entry.get("at") or "",
                "fromVersionId": entry.get("fromVersionId") or "",
                "fromLabel": entry.get("fromLabel") or "",
                "toVersionId": entry.get("toVersionId") or "",
                "toLabel": entry.get("toLabel") or "",
            })
        point_version_id = _row_get(point, "version_id") or None
        if point_version_id == UNSCHEDULED_VERSION_ID:
            version_label = "未排期"
        elif point_version_id:
            version_label = labels.get(point_version_id) or "未知版本"
        else:
            version_label = row["version_label"]
        point_items.append({
            "id": point["id"],
            "requirementId": point["requirement_id"],
            "title": point["title"],
            "detail": point["detail"],
            "status": point["status"],
            "position": point["position"],
            "versionId": point_version_id,
            "versionLabel": version_label,
            "history": version_history,
        })

    impacts: list[dict[str, str]] = []
    for item in _safe_json_value_array(_row_get(row, "design_impacts_json")):
        if isinstance(item, dict):
            impacts.append({
                "dimension": item.get("dimension") or "",
                "detail": item.get("detail") or "",
                "status": item.get("status") or "待确认",
            })
    pages: list[dict[str, str]] = []
    for index, page in enumerate(_safe_json_value_array(_row_get(row, "prototype_pages_json"))):
        if not isinstance(page, dict):
            page = {}
        pages.append({
            "id": page.get("id") or f"page-{index + 1}",
            "title": page.get("title") or f"页面 {index + 1}",
            "description": page.get("description") or "",
        })
    vp_html = _row_get(version_prototype, "prototype_html") if version_prototype is not None else None
    vp_generated = _row_get(version_prototype, "prototype_generated_at") if version_prototype is not None else None
    result: dict[str, Any] = {
        "id": row["id"],
        "projectId": row["project_id"],
        "title": row["title"],
        "summary": row["summary"],
        "requirementNo": _row_get(row, "requirement_no") or None,
        "versionId": requirement_version or None,
        "versionLabel": row["version_label"],
        "priority": row["priority"],
        "refineStatus": row["refine_status"],
        "deliveryStatus": row["delivery_status"],
        "businessUnitId": _row_get(row, "business_unit_id") or "",
        "designStatus": _row_get(row, "design_status") or "待确认",
        "points": point_items,
        "documentIds": document_ids,
        "designFlow": _row_get(row, "design_flow") or "",
        "designNote": _row_get(row, "design_note") or "",
        "designLogic": _row_get(row, "design_logic") or "",
        "designImpacts": impacts,
        "designFlows": _safe_json_array(_row_get(row, "design_flows_json")),
        "prototypeDraft": _row_get(row, "prototype_draft") or "",
        "prototypePages": pages,
        "prototypeHtml": vp_html or _row_get(row, "prototype_html") or "",
        "prototypeGeneratedAt": vp_generated or _row_get(row, "prototype_generated_at") or "",
        "prototypeVersionLevel": bool(vp_html),
        "prototypeDesign": prototype_design,
        "effortHours": _row_get(row, "effort_hours") or 0,
        "actualHours": _row_get(row, "actual_hours") or 0,
        "dueDate": _row_get(row, "due_date") or "",
        "deliveryNote": _row_get(row, "delivery_note") or "",
        "history": [{
            "id": item["id"], "kind": item["kind"], "content": item["content"], "createdAt": item["created_at"]
        } for item in history],
    }
    if not result["requirementNo"]:
        result.pop("requirementNo")
    if not result["versionId"]:
        result.pop("versionId")
    if prototype_design is None:
        result.pop("prototypeDesign")
    return result


def _list_documents(db: sqlite3.Connection, project_id: str) -> list[dict[str, Any]]:
    rows = db.execute("SELECT * FROM documents WHERE project_id = ? ORDER BY rowid ASC", (project_id,)).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        item: dict[str, Any] = {
            "id": row["id"],
            "projectId": row["project_id"],
            "title": row["title"],
            "type": row["type"],
            "status": row["status"],
            "updatedAt": row["updated_at"],
            "size": row["size"],
            "content": row["content"],
            "folderId": _row_get(row, "folder_id") or None,
            "enabled": _row_get(row, "enabled", 1) != 0,
        }
        file_path = _row_get(row, "file_path")
        if file_path:
            item["filePath"] = file_path
        mime_type = _row_get(row, "mime_type")
        if mime_type:
            item["mimeType"] = mime_type
        item["businessUnitId"] = _row_get(row, "business_unit_id") or None
        item["versionId"] = _row_get(row, "version_id") or None
        result.append(item)
    return result


def _get_brp(db: sqlite3.Connection, project_id: str, version_id: str | None) -> dict[str, Any] | None:
    if not version_id:
        return None
    for document in _list_documents(db, project_id):
        if document.get("type") == "BRP" and document.get("versionId") == version_id:
            return document
    return None


def _get_prd(db: sqlite3.Connection, project_id: str, version_id: str) -> dict[str, Any] | None:
    row = db.execute(
        "SELECT * FROM prd_documents WHERE project_id = ? AND version_id = ?", (project_id, version_id)
    ).fetchone()
    if row is None:
        return None
    raw_sections = _safe_json_value_array(_row_get(row, "sections_json"))
    sections: list[dict[str, Any]] = []
    for index, item in enumerate(raw_sections):
        if isinstance(item, str):
            section: Mapping[str, Any] = {"id": f"s-{index}", "title": f"章节 {index + 1}", "body": item}
        elif isinstance(item, dict):
            section = item
        else:
            section = {}
        sections.append({
            "id": section.get("id") or f"s-{index}",
            "title": section.get("title") or f"章节 {index + 1}",
            "body": section.get("body") or "",
        })
    screenshots = [item for item in _safe_json_value_array(_row_get(row, "screenshots_json")) if isinstance(item, dict)]
    return {
        "id": row["id"],
        "projectId": row["project_id"],
        "versionId": row["version_id"],
        "title": row["title"],
        "version": row["version"],
        "updatedAt": row["updated_at"],
        "sections": sections,
        "screenshots": screenshots,
    }


def _get_version_prototype(db: sqlite3.Connection, version_id: str) -> dict[str, Any] | None:
    row = db.execute("SELECT * FROM versions WHERE id = ?", (version_id,)).fetchone()
    if row is None:
        return None
    html = _row_get(row, "prototype_html") or ""
    if not html:
        return None
    meta = _safe_json_value(_row_get(row, "prototype_meta_json"))
    meta = meta if isinstance(meta, dict) else {}
    raw_screens = meta.get("screens")
    screens = [item for item in raw_screens if isinstance(item, str) and item.strip()] if isinstance(raw_screens, list) else []
    raw_models = meta.get("screenModels")
    screen_models = [
        item for item in raw_models
        if isinstance(item, dict) and "type" in item
    ] if isinstance(raw_models, list) else []
    return {
        "versionId": version_id,
        "html": html,
        "screens": screens,
        "screenModels": screen_models,
        "generatedAt": _row_get(row, "prototype_generated_at") or "",
    }


def _list_code_repositories(db: sqlite3.Connection, project_id: str) -> list[dict[str, Any]]:
    """Shared workspace repositories scoped through project/unit/branch bindings."""
    try:
        rows = db.execute("SELECT * FROM code_repositories ORDER BY rowid ASC").fetchall()
        unit_projects = {row["id"]: row["project_id"] for row in db.execute("SELECT id, project_id FROM business_units").fetchall()}
        bindings_rows = db.execute("SELECT * FROM code_repository_bindings ORDER BY rowid ASC").fetchall()
        branch_rows = db.execute("SELECT * FROM code_repository_branches").fetchall()
        index_rows = db.execute("SELECT * FROM code_repository_indexes").fetchall()
    except sqlite3.OperationalError:
        return []
    branch_heads = {(row["repository_id"], row["branch"]): row for row in branch_rows}
    indexes = {(row["repository_id"], row["commit_sha"]): row for row in index_rows}
    bindings_by_repository: dict[str, list[Any]] = {}
    for binding in bindings_rows:
        if binding["business_unit_id"] not in unit_projects:
            continue
        bindings_by_repository.setdefault(binding["repository_id"], []).append(binding)
    result: list[dict[str, Any]] = []
    for row in rows:
        all_bindings = bindings_by_repository.get(row["id"]) or []
        scoped_bindings = [binding for binding in all_bindings if unit_projects.get(binding["business_unit_id"]) == project_id]
        if not scoped_bindings:
            continue
        bindings: list[dict[str, Any]] = []
        for binding in all_bindings:
            head = branch_heads.get((binding["repository_id"], binding["branch"]))
            index_row = indexes.get((binding["repository_id"], head["commit_sha"])) if head else None
            parsed_index = None
            try:
                parsed = json.loads(index_row["index_json"] if index_row else "")
                if isinstance(parsed, dict) and isinstance(parsed.get("fileCount"), (int, float)) and not isinstance(parsed.get("fileCount"), bool):
                    parsed_index = parsed
            except Exception:
                parsed_index = None
            item_binding = {
                "projectId": unit_projects.get(binding["business_unit_id"], ""),
                "businessUnitId": binding["business_unit_id"], "branch": binding["branch"] or "",
                "commit": head["commit_sha"] if head else "",
                "lastIndexedAt": index_row["indexed_at"] if index_row else "",
            }
            if parsed_index is not None:
                item_binding["index"] = parsed_index
            bindings.append(item_binding)
        primary_row = scoped_bindings[0]
        primary = next((binding for binding in bindings if binding["projectId"] == project_id and binding["businessUnitId"] == primary_row["business_unit_id"] and binding["branch"] == primary_row["branch"]), None)
        item = {
            "id": row["id"],
            "projectId": project_id,
            "name": row["name"],
            "path": row["path"],
            "sourceType": "remote" if _row_get(row, "source_type") == "remote" else "local",
            "remoteUrl": _row_get(row, "remote_url") or "",
            "businessUnitId": primary_row["business_unit_id"],
            "businessUnitIds": list(dict.fromkeys(binding["business_unit_id"] for binding in scoped_bindings)),
            "module": _row_get(row, "module") or "",
            "branch": primary_row["branch"] or "",
            "description": _row_get(row, "description") or "",
            "enabled": _row_get(row, "enabled", 1) != 0,
            "lastIndexedAt": primary.get("lastIndexedAt", "") if primary else "",
            "bindings": bindings,
            "createdAt": _row_get(row, "created_at") or "",
            "updatedAt": _row_get(row, "updated_at") or "",
        }
        if primary and primary.get("index") is not None:
            item["index"] = primary["index"]
        result.append(item)
    return result


def _existing_functionality_snapshot(
    db: sqlite3.Connection,
    project_id: str,
    business_unit_id: str | None = None,
    text: str = "",
) -> dict[str, Any]:
    """Port of ``WorkspaceDatabase.getExistingFunctionalitySnapshot``."""
    if db.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
        raise ValueError("项目不存在")
    units = _list_business_units(db, project_id)
    repositories = []
    for repo in _list_code_repositories(db, project_id):
        if not repo.get("enabled"):
            continue
        for binding in repo.get("bindings") or []:
            if binding.get("projectId") != project_id:
                continue
            if business_unit_id and binding.get("businessUnitId") != business_unit_id:
                continue
            view = {
                **repo, "projectId": project_id, "businessUnitId": binding.get("businessUnitId"),
                "businessUnitIds": [binding.get("businessUnitId")], "branch": binding.get("branch", ""),
                "lastIndexedAt": binding.get("lastIndexedAt", ""), "bindings": [binding],
            }
            view.pop("index", None)
            if binding.get("index") is not None:
                view["index"] = binding["index"]
            repositories.append(view)
    snapshot_repositories = [
        to_existing_functionality_repository(repo, repository_scope_label(repo, units)) for repo in repositories
    ]
    requirement_rows = db.execute(
        "SELECT id, title, version_label, design_status, design_logic, design_flows_json, business_unit_id "
        "FROM requirements WHERE project_id = ? ORDER BY rowid ASC",
        (project_id,),
    ).fetchall()
    requirements: list[dict[str, Any]] = []
    for row in requirement_rows:
        if business_unit_id and _row_get(row, "business_unit_id") and _row_get(row, "business_unit_id") != business_unit_id:
            continue
        requirements.append({
            "id": row["id"],
            "title": row["title"],
            "versionLabel": row["version_label"],
            "designStatus": _row_get(row, "design_status") or "待确认",
            "designLogic": _row_get(row, "design_logic") or "",
            "designFlows": _safe_json_array(_row_get(row, "design_flows_json") or ""),
        })
    matches = match_existing_features(text, repositories, 18, requirements) if text else []
    return make_existing_functionality_snapshot(snapshot_repositories, requirements, matches)


def _list_risk_items(db: sqlite3.Connection, project_id: str, version_id: str | None = None) -> list[dict[str, Any]]:
    sql = "SELECT * FROM risk_items WHERE project_id = ?"
    params: list[Any] = [project_id]
    if version_id:
        sql += " AND version_id = ?"
        params.append(version_id)
    sql += " ORDER BY CASE severity WHEN '高' THEN 0 WHEN '中' THEN 1 ELSE 2 END, rowid ASC"
    try:
        rows = db.execute(sql, params).fetchall()
    except sqlite3.OperationalError:
        return []
    version_labels = {item["id"]: item["label"] for item in _list_versions(db, project_id)}
    requirements = {item["id"]: item["title"] for item in _list_requirements(db, project_id)}
    result: list[dict[str, Any]] = []
    for row in rows:
        severity = row["severity"] if row["severity"] in ("高", "中") else "低"
        result.append({
            "id": row["id"],
            "projectId": row["project_id"],
            "businessUnitId": _row_get(row, "business_unit_id") or None,
            "versionId": row["version_id"],
            "versionLabel": version_labels.get(row["version_id"], ""),
            "relatedVersionId": row["related_version_id"],
            "relatedVersionLabel": version_labels.get(row["related_version_id"], ""),
            "requirementId": row["requirement_id"],
            "requirementTitle": requirements.get(row["requirement_id"], ""),
            "relatedRequirementId": row["related_requirement_id"],
            "relatedRequirementTitle": requirements.get(row["related_requirement_id"], ""),
            "riskType": row["risk_type"],
            "severity": severity,
            "title": row["title"],
            "detail": row["detail"],
            "suggestion": row["suggestion"],
            "status": row["status"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        })
    return result


def requirements_for_version(db: sqlite3.Connection, project_id: str, version: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Requirements explicitly bound to ``version.id``, else matched by label."""
    return [
        requirement for requirement in _list_requirements(db, project_id)
        if (requirement.get("versionId") == version.get("id") if requirement.get("versionId") else requirement.get("versionLabel") == version.get("label"))
    ]


# ---------------------------------------------------------------------------
# Structured source fields / BRP sections
# ---------------------------------------------------------------------------

_SOURCE_REF_RE = re.compile(r"\[来源\s*[:：]\s*([A-Za-z]+)\s*[:：]\s*([^\]]+)\]")
_TODO_LINE_RE = re.compile(r"TODO|待确认")


def structured_fields_from_markdown(markdown: str) -> dict[str, list[str]]:
    """Derive ``[来源: KIND: value]`` tokens and TODO lines from Markdown."""
    matches = _SOURCE_REF_RE.finditer(markdown)
    source_refs: list[str] = []
    for match in matches:
        ref = f"{match.group(1).upper()}:{_js_trim(match.group(2))}"
        if ref not in source_refs:
            source_refs.append(ref)
    open_questions = [
        _js_trim(line) for line in re.split(r"\r?\n", markdown)
        if _TODO_LINE_RE.search(line)
    ]
    open_questions = [_js_trim(line) for line in open_questions if _js_trim(line)][:20]
    return {"sourceRefs": source_refs, "requirementPointIds": [], "openQuestions": open_questions}


def parse_brp_structured_sections(markdown: str) -> list[dict[str, Any]]:
    """Derived structured view for BRP (source of truth stays the Markdown baseline)."""
    sections: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    fenced = False

    def commit() -> None:
        nonlocal current
        if current is None:
            return
        body = "\n".join(current["lines"]).strip()
        fields = structured_fields_from_markdown(body)
        sections.append({
            "id": current["id"],
            "title": current["title"],
            "body": body,
            **fields,
        })
        current = None

    for line in str(markdown or "").replace("\r\n", "\n").split("\n"):
        if line.strip().startswith("```"):
            fenced = not fenced
        match = re.match(r"^##\s+(.+?)\s*$", line) if not fenced else None
        if match:
            commit()
            current = {"id": f"brp-s{len(sections) + 1}", "title": match.group(1), "lines": []}
        elif current is not None:
            current["lines"].append(line)
    commit()
    return sections


def _includes_requirement(markdown: str, requirement: Mapping[str, Any]) -> bool:
    requirement_no = requirement.get("requirementNo") or ""
    return (
        requirement.get("title", "") in markdown
        or requirement.get("id", "") in markdown
        or bool(requirement_no and requirement_no in markdown)
    )


def _display_time(value: str) -> str:
    if not value:
        return "未知时间"
    raw = str(value)
    try:
        timestamp = _dt.datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if timestamp.tzinfo is None:
            timestamp = timestamp.astimezone()
        else:
            timestamp = timestamp.astimezone()
        return f"{timestamp.year}/{timestamp.month}/{timestamp.day} {timestamp.hour:02d}:{timestamp.minute:02d}:{timestamp.second:02d}"
    except Exception:
        return raw


def _document_for_version(db: sqlite3.Connection, project_id: str, version: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [_get_requirement_detail(db, requirement["id"]) for requirement in requirements_for_version(db, project_id, version)]


def _selected_documents(db: sqlite3.Connection, project_id: str, version: Mapping[str, Any], details: list[Mapping[str, Any]]) -> list[dict[str, str]]:
    linked_ids = {doc_id for detail in details for doc_id in (detail.get("documentIds") or [])}
    candidates = []
    for document in _list_documents(db, project_id):
        if not document.get("enabled") or document.get("type") in ("BRP", "PRD", "原型"):
            continue
        version_matches = document.get("versionId") == version.get("id")
        unit_matches = bool(document.get("businessUnitId")) and document.get("businessUnitId") == version.get("businessUnitId")
        if not (version_matches or unit_matches or document["id"] in linked_ids):
            continue
        candidates.append(document)
    candidates.sort(key=lambda document: 0 if document["id"] in linked_ids else 1)
    result: list[dict[str, str]] = []
    for document in candidates[:8]:
        content = re.sub(r"\s+", " ", str(document.get("content") or "")).strip()[:1600]
        result.append({
            "id": document["id"],
            "title": document["title"],
            "type": document["type"],
            "content": content,
        })
    return result


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------

def validate_source_references(db: sqlite3.Connection, project_id: str, version: Mapping[str, Any], markdown: str) -> list[dict[str, str]]:
    """Verify structured ``[来源: ...]`` tokens point at real current objects."""
    matches = list(_SOURCE_REF_RE.finditer(markdown))
    issues: list[dict[str, str]] = []
    seen: set[str] = set()
    reqs = requirements_for_version(db, project_id, version)
    docs = _list_documents(db, project_id)
    existing = _existing_functionality_snapshot(
        db,
        project_id,
        version.get("businessUnitId"),
        " ".join(f"{requirement.get('title', '')} {requirement.get('summary', '')}" for requirement in reqs),
    )
    code_corpus = "\n".join([
        existing.get("summary", ""),
        "\n".join(describe_existing_feature_match(match) for match in existing.get("matches", [])),
        "\n".join(
            f"{repository.get('name', '')} {' '.join(repository.get('routes') or [])} {' '.join(repository.get('components') or [])}"
            for repository in existing.get("repositories", [])
        ),
    ]).lower()
    brp = _get_brp(db, project_id, version.get("id"))
    brp_titles = [normalize_template_heading(title) for title in _heading_texts(brp["content"])] if brp else []
    for match in matches:
        kind = match.group(1).upper()
        value = _js_trim(match.group(2))
        key = f"{kind}:{value}"
        if key in seen:
            continue
        seen.add(key)
        if kind == "REQ":
            found = any(
                requirement["id"] == value
                or (requirement.get("requirementNo") or "") == value
                or requirement["title"] == value
                or value in requirement["title"]
                or requirement["title"] in value
                for requirement in reqs
            )
            if not found:
                issues.append(_issue(f"source-req-{value}", "block", f"来源引用无效：{match.group(0)} 不属于当前版本需求。"))
        elif kind == "DOC":
            found = any(
                document.get("enabled") and (
                    document["title"] == value or value in document["title"] or document["title"] in value
                )
                for document in docs
            )
            if not found:
                issues.append(_issue(f"source-doc-{value}", "block", f"来源引用无效：未找到文档「{value}」。"))
        elif kind == "CODE":
            needle = value.lower()
            if not needle or needle not in code_corpus:
                issues.append(_issue(f"source-code-{value}", "warn", f"代码来源「{value}」未在当前已索引代码 / 已有功能快照中匹配到，请核对。"))
        elif kind == "BRP":
            normalized = normalize_template_heading(value)
            found = bool(brp) and (
                version.get("label", "") in value
                or any(title in normalized or normalized in title for title in brp_titles)
            )
            if not found:
                issues.append(_issue(f"source-brp-{value}", "warn", f"BRP 来源「{value}」未匹配当前版本章节，请核对。"))
        else:
            issues.append(_issue(f"source-unknown-{kind}-{value}", "warn", f"未识别的来源类型「{kind}」：{match.group(0)}"))
    return issues


def validate_brp(
    db: sqlite3.Connection,
    project_id: str,
    version: Mapping[str, Any],
    reqs: list[Mapping[str, Any]],
    details: list[Mapping[str, Any]] | None = None,
    template: Mapping[str, Any] | None = None,
) -> list[dict[str, str]]:
    """Deterministic BRP gates: structure, coverage, sources, scope."""
    doc = _get_brp(db, project_id, version.get("id"))
    if not doc:
        return [_issue("brp-missing", "block", "尚未生成 BRP 草稿。")]
    issues: list[dict[str, str]] = []
    markdown = doc.get("content") or ""
    headings = _heading_texts(markdown)
    if not headings:
        issues.append(_issue("brp-no-headings", "block", "BRP 没有可识别的一级 / 二级章节标题。"))
    if template:
        for index, title in enumerate(_template_missing_sections(headings, template)):
            issues.append(_issue(f"brp-template-{index}", "block", f"不符合项目模板「{template.get('name')} v{template.get('version')}」：缺少章节「{title}」"))
        for index, title in enumerate(_template_missing_outline(markdown, template)):
            issues.append(_issue(f"brp-template-format-{index}", "warn", f"模板格式提示：未找到「{title}」相关子结构，建议按启用模板补全。"))
    else:
        for section in _missing_sections(headings, _REQUIRED_BRP_SECTIONS):
            issues.append(_issue(f"brp-missing-{section['key']}", "block", f"缺少必需章节：{section['label']}"))
    if len(re.sub(r"\s", "", markdown)) < 80:
        issues.append(_issue("brp-too-short", "block", "BRP 正文过短，无法说明当前版本变更。"))
    for requirement in reqs:
        if not _includes_requirement(markdown, requirement):
            issues.append(_issue(f"brp-req-{requirement['id']}", "block", f"未覆盖当前版本需求：{requirement['title']}"))
    detail_list = details if details is not None else _document_for_version(db, project_id, version)
    for detail in detail_list:
        for point in detail.get("points") or []:
            if point["title"] not in markdown:
                issues.append(_issue(f"brp-point-{point['id']}", "warn", f"建议在 BRP 中承接需求点：{detail.get('title', '')} / {point['title']}"))
    todo_count = _count_todo_markdown(markdown)
    if todo_count > 0:
        issues.append(_issue("brp-todo", "warn", f"保留了 {todo_count} 处待确认信息，确认基线前需人工补齐或明确接受。"))
    issues.extend(validate_source_references(db, project_id, version, markdown))
    if re.search(r"市场规模|市场份额|竞品分析|TAM|SAM|SOM", markdown):
        issues.append(_issue("brp-market", "block", "内部交付 BRP 不得混入商业化市场分析、市场份额或 TAM/SAM/SOM 预测。"))
    if not re.search(r"\[来源[:：]|来源[:：]|\[来源: REQ:|REQ[-_A-Z0-9]|\[来源: CODE:", markdown):
        issues.append(_issue("brp-no-sources", "warn", "未识别到来源标注；正文中的业务事实应能回链到需求、文档或代码。"))
    return issues


def _screenshot_coverage(db: sqlite3.Connection, project_id: str, version: Mapping[str, Any], reqs: list[Mapping[str, Any]]) -> tuple[int, set[str]]:
    prd = _get_prd(db, project_id, version.get("id"))
    screenshots = (prd or {}).get("screenshots") or []
    requirement_ids = {requirement["id"] for requirement in reqs}
    covered = {shot["requirementId"] for shot in screenshots if shot.get("requirementId") in requirement_ids}
    return len(screenshots), covered


def validate_prd(
    db: sqlite3.Connection,
    project_id: str,
    version: Mapping[str, Any],
    reqs: list[Mapping[str, Any]],
    details: list[Mapping[str, Any]] | None = None,
    template: Mapping[str, Any] | None = None,
) -> list[dict[str, str]]:
    """Deterministic PRD gates: BRP linkage, structure, coverage, screenshots."""
    prd = _get_prd(db, project_id, version.get("id"))
    if not prd:
        return [_issue("prd-missing", "block", "尚未生成 PRD 草稿。")]
    issues: list[dict[str, str]] = []
    if not _get_brp(db, project_id, version.get("id")):
        issues.append(_issue("prd-missing-brp", "block", "PRD 必须承接当前版本 BRP；请先生成 BRP 业务基线。"))
    full_markdown = "\n\n".join(f"## {section['title']}\n\n{section['body']}" for section in prd["sections"])
    titles = [section["title"] for section in prd["sections"]]
    if template:
        for index, title in enumerate(_template_missing_sections(titles, template)):
            issues.append(_issue(f"prd-template-{index}", "block", f"不符合项目模板「{template.get('name')} v{template.get('version')}」：缺少章节「{title}」"))
        for index, title in enumerate(_template_missing_outline(full_markdown, template)):
            issues.append(_issue(f"prd-template-format-{index}", "warn", f"模板格式提示：未找到「{title}」相关子结构，建议按启用模板补全。"))
    else:
        for section in _missing_sections(titles, _REQUIRED_PRD_SECTIONS):
            issues.append(_issue(f"prd-missing-{section['key']}", "block", f"缺少必需章节：{section['label']}"))
    if len(re.sub(r"\s", "", full_markdown)) < 120:
        issues.append(_issue("prd-too-short", "block", "PRD 正文过短，无法说明当前版本变更。"))
    for requirement in reqs:
        if not _includes_requirement(full_markdown, requirement):
            issues.append(_issue(f"prd-req-{requirement['id']}", "block", f"PRD 未覆盖当前版本需求：{requirement['title']}"))
    detail_list = details if details is not None else _document_for_version(db, project_id, version)
    for detail in detail_list:
        for point in detail.get("points") or []:
            if point["title"] not in full_markdown:
                issues.append(_issue(f"prd-point-{point['id']}", "block", f"PRD 未覆盖需求点：{detail.get('title', '')} / {point['title']}"))
    shot_count, covered = _screenshot_coverage(db, project_id, version, reqs)
    if reqs and shot_count == 0:
        issues.append(_issue("prd-no-screenshots", "block", "当前版本 PRD 尚无原型页面截图，不能形成“每个需求对应截图”的完整产出。"))
    else:
        for requirement in reqs:
            if requirement["id"] not in covered:
                issues.append(_issue(f"prd-shot-{requirement['id']}", "warn", f"需求「{requirement['title']}」尚无对应页面截图；若为非界面需求请显式标注，否则重新抓取截图。"))
            detail = next((item for item in detail_list if item.get("id") == requirement["id"]), None)
            ui_related = bool(detail and (len(detail.get("points") or []) > 0 or re.search(r"页面|界面|表单|列表|弹窗|工作台|看板", f"{requirement.get('title', '')} {requirement.get('summary', '')}")))
            if ui_related and requirement["id"] not in covered:
                already = any(item["id"] == f"prd-shot-{requirement['id']}" and item["severity"] == "warn" for item in issues)
                if not already:
                    issues.append(_issue(f"prd-shot-{requirement['id']}", "warn", f"需求「{requirement['title']}」尚无对应页面截图。"))
    todo_count = _count_todo_markdown(full_markdown)
    if todo_count > 0:
        issues.append(_issue("prd-todo", "warn", f"PRD 仍有 {todo_count} 处待确认信息，确认前需补齐或明确接受。"))
    issues.extend(validate_source_references(db, project_id, version, full_markdown))
    if not re.search(r"\[来源[:：]|来源[:：]|REQ[-_A-Z0-9]|\[来源: CODE:", full_markdown):
        issues.append(_issue("prd-no-sources", "warn", "未识别到来源标注；规则、数据与验收应可回链到来源。"))
    return issues


def validate_prototype(db: sqlite3.Connection, version: Mapping[str, Any], reqs: list[Mapping[str, Any]]) -> list[dict[str, str]]:
    """Version-level interactive prototype coverage gates."""
    prototype = _get_version_prototype(db, version.get("id"))
    if not prototype or not prototype.get("html") or "interactive-prototype-v2" not in prototype["html"]:
        return [_issue("prototype-missing", "block", "当前版本还没有可交互的版本级原型。")]
    issues: list[dict[str, str]] = []
    if not prototype["screens"]:
        issues.append(_issue("prototype-no-screens", "block", "版本原型没有可识别的页面清单。"))
    if reqs:
        covered = {screen.get("requirementId") for screen in prototype["screenModels"] if screen.get("requirementId")}
        for requirement in reqs:
            if requirement["id"] not in covered:
                issues.append(_issue(f"prototype-req-{requirement['id']}", "warn", f"版本原型未标明覆盖需求：{requirement['title']}"))
        for detail in [_get_requirement_detail(db, requirement["id"]) for requirement in reqs]:
            for point in detail.get("points") or []:
                covered_point = any(
                    screen.get("requirementId") == detail["id"]
                    and point["id"] in (screen.get("requirementPointIds") or [])
                    for screen in prototype["screenModels"]
                )
                if not covered_point:
                    issues.append(_issue(f"prototype-point-{point['id']}", "warn", f"版本原型未标明覆盖需求点：{point['title']}"))
    if not re.search(r"<button|<a\s|<input|<select|<textarea", prototype["html"], re.IGNORECASE):
        issues.append(_issue("prototype-not-interactive", "block", "原型 HTML 未发现可交互控件。"))
    return issues


# ---------------------------------------------------------------------------
# Artifact digest, confirmation evidence and overview
# ---------------------------------------------------------------------------

def _confirmation_key(project_id: str, version_id: str, kind: str) -> str:
    return f"delivery_confirmation:{project_id}:{version_id}:{kind}"


def _read_confirmation(db: sqlite3.Connection, project_id: str, version_id: str, kind: str) -> dict[str, Any] | None:
    try:
        raw = _get_setting(db, _confirmation_key(project_id, version_id, kind))
        if not raw:
            return None
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) and parsed.get("digest") else None
    except Exception:
        return None


def _artifact_digest(db: sqlite3.Connection, project_id: str, version: Mapping[str, Any], kind: str) -> str:
    payload = ""
    if kind == "brp":
        payload = (_get_brp(db, project_id, version.get("id")) or {}).get("content") or ""
    elif kind == "prd":
        prd = _get_prd(db, project_id, version.get("id"))
        if prd:
            screenshots = [
                ":".join(
                    _template_str(shot.get(field, _MISSING), missing=shot.get(field, _MISSING) is _MISSING)
                    for field in ("id", "screenTitle", "filePath")
                )
                for shot in (prd.get("screenshots") or [])
            ]
            payload = _dump_json({
                "title": prd.get("title"),
                "version": prd.get("version"),
                "sections": prd.get("sections"),
                "screenshots": screenshots,
            })
        else:
            payload = ""
    else:
        payload = (_get_version_prototype(db, version.get("id")) or {}).get("html") or ""
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def delivery_artifact_digest(db: sqlite3.Connection, project_id: str, version_id: str, kind: str) -> str:
    """SHA-256 of the artifact payload for the current version content."""
    version = next((item for item in _list_versions(db, project_id) if item["id"] == version_id), None)
    if not version:
        raise ValueError("版本不存在")
    return _artifact_digest(db, project_id, version, kind)


def _confirmation_evidence(stored: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "digest": stored.get("digest") or "",
        "confirmedAt": stored.get("confirmedAt") or "",
        "localUserLabel": stored.get("localUserLabel") or "",
        "acceptedDeterministicWarnings": stored.get("acceptedDeterministicWarnings") or [],
        "acceptedReviewWarnings": stored.get("acceptedReviewWarnings") or [],
        "reviewModel": stored.get("reviewModel") or "",
        "reviewDigest": stored.get("reviewDigest") or "",
        "reviewReviewedAt": stored.get("reviewReviewedAt") or "",
    }


def get_delivery_confirmation_evidence(
    db: sqlite3.Connection, project_id: str, version_id: str, kind: str
) -> dict[str, Any] | None:
    """Evidence recorded for the current content digest, or None when stale/missing."""
    stored = _read_confirmation(db, project_id, version_id, kind)
    if not stored:
        return None
    version = next((item for item in _list_versions(db, project_id) if item["id"] == version_id), None)
    if not version or stored.get("digest") != _artifact_digest(db, project_id, version, kind):
        return None
    return _confirmation_evidence(stored)


def _artifact_state(
    db: sqlite3.Connection,
    project_id: str,
    version_id: str,
    kind: str,
    label: str,
    exists: bool,
    summary: str,
    updated_at: str,
    issues: list[dict[str, str]],
    digest: str,
    stored: Mapping[str, Any] | None,
) -> dict[str, Any]:
    confirmed = bool(stored and stored.get("digest") == digest and exists)
    state: dict[str, Any] = {
        "kind": kind,
        "label": label,
        "exists": exists,
        "ready": bool(exists and not any(item.get("severity") == "block" for item in issues)),
        "confirmed": confirmed,
        "confirmedAt": (stored.get("confirmedAt") or "") if confirmed else "",
        "stale": bool(stored and stored.get("digest") != digest),
        "review": read_semantic_review(db, project_id, version_id, kind, digest),
        "summary": summary,
        "updatedAt": updated_at,
        "issues": issues,
    }
    if confirmed and stored:
        state["confirmation"] = _confirmation_evidence(stored)
    return state


def get_delivery_overview(
    db: sqlite3.Connection, project_id: str, version_id: str | None, model: Mapping[str, Any]
) -> dict[str, Any]:
    """Assemble context sources and per-artifact gates for the delivery center."""
    project = _get_project(db)
    if project.get("id") != project_id:
        raise ValueError("项目上下文不一致")
    versions = _list_versions(db, project_id)
    version = next((item for item in versions if item["id"] == version_id), None)
    if version is None:
        version = next((item for item in versions if item.get("isCurrent")), None)
    if version is None and versions:
        version = versions[0]
    if version is None:
        raise ValueError("当前项目还没有版本")
    unit_name = next((unit["name"] for unit in _list_business_units(db, project_id) if unit["id"] == version.get("businessUnitId")), None) or "未归属业务单元"
    reqs = requirements_for_version(db, project_id, version)
    details = [_get_requirement_detail(db, requirement["id"]) for requirement in reqs]
    point_count = sum(len(detail.get("points") or []) for detail in details)
    confirmed_design_count = sum(1 for requirement in reqs if requirement.get("designStatus") == "已确认")
    docs = _selected_documents(db, project_id, version, details)
    repo_count = sum(
        1 for repository in _list_code_repositories(db, project_id)
        if repository.get("enabled")
        for binding in repository.get("bindings") or []
        if binding.get("projectId") == project_id
        and (not version.get("businessUnitId") or binding.get("businessUnitId") == version.get("businessUnitId"))
        and binding.get("index")
    )
    brp = _get_brp(db, project_id, version.get("id"))
    prd = _get_prd(db, project_id, version.get("id"))
    prototype = _get_version_prototype(db, version.get("id"))
    brp_template = get_effective_brp_template(db, project_id)
    prd_template = get_active_delivery_template(db, project_id, "prd")

    goal = (version.get("summary") or "").strip()
    req_count = len(reqs)
    covered_point_reqs = sum(1 for requirement in reqs if (requirement.get("pointCount") or 0) > 0)
    requirements_detail = (
        "；".join(f"{item.get('priority', '')} · {item.get('title', '')}" for item in reqs[:4])
        + (f" 等 {req_count} 条" if req_count > 4 else "")
    ) if reqs else "尚未录入当前版本需求"
    prototype_screens = (prototype or {}).get("screens") or []
    sources: list[dict[str, Any]] = [
        {
            "key": "version-goal", "label": "版本目标",
            "count": 1 if goal else 0,
            "detail": goal or "尚未填写版本目标与范围说明",
            "state": "ready" if goal else "missing",
        },
        {
            "key": "requirements", "label": "版本需求", "count": req_count,
            "detail": requirements_detail,
            "state": "ready" if req_count else "missing",
        },
        {
            "key": "points", "label": "需求点", "count": point_count,
            "detail": f"覆盖 {covered_point_reqs} / {req_count} 条需求" if point_count else "尚未拆解需求点，PRD 无法按点追踪与验收",
            "state": "ready" if point_count else "missing",
        },
        {
            "key": "designs", "label": "已确认需求设计", "count": confirmed_design_count,
            "detail": f"{confirmed_design_count} / {req_count} 条需求的设计已确认" if req_count else "尚无需求设计",
            "state": "ready" if req_count > 0 and confirmed_design_count == req_count else ("partial" if confirmed_design_count > 0 else "missing"),
        },
        {
            "key": "documents", "label": "关联 / 版本文档", "count": len(docs),
            "detail": "；".join(document["title"] for document in docs[:4]) if docs else "未找到当前版本关联的参考资料",
            "state": "ready" if docs else "missing",
        },
        {
            "key": "code", "label": "已索引代码库", "count": repo_count,
            "detail": f"{repo_count} 个代码库已索引，可对照现有功能与设计基线" if repo_count else "尚未加载当前业务单元的代码库记忆",
            "state": "ready" if repo_count else "missing",
        },
        {
            "key": "brp", "label": "BRP 业务基线", "count": 1 if brp else 0,
            "detail": f"{brp.get('title')} · 更新于 {_display_time(brp.get('updatedAt') or '')}" if brp else "尚未生成 BRP",
            "state": "ready" if brp else "missing",
        },
        {
            "key": "prototype", "label": "版本级原型", "count": len(prototype_screens) if prototype else 0,
            "detail": f"{len(prototype_screens)} 个页面 · 生成于 {_display_time(prototype.get('generatedAt') or '')}" if prototype and prototype.get("html") else "尚未生成版本级可交互原型",
            "state": "ready" if prototype and prototype.get("html") else "missing",
        },
    ]

    brp_issues = validate_brp(db, project_id, version, reqs, details, brp_template)
    prototype_issues = validate_prototype(db, version, reqs)
    prd_issues = validate_prd(db, project_id, version, reqs, details, prd_template)
    artifacts = [
        _artifact_state(
            db, project_id, version["id"], "brp", "BRP", bool(brp),
            "版本级业务需求基线" if brp else "未生成",
            (brp or {}).get("updatedAt") or "", brp_issues,
            _artifact_digest(db, project_id, version, "brp"),
            _read_confirmation(db, project_id, version["id"], "brp"),
        ),
        _artifact_state(
            db, project_id, version["id"], "prototype", "可交互原型", bool(prototype and prototype.get("html")),
            f"版本级整体原型 · {len(prototype_screens)} 个页面" if prototype and prototype.get("html") else "未生成",
            (prototype or {}).get("generatedAt") or "", prototype_issues,
            _artifact_digest(db, project_id, version, "prototype"),
            _read_confirmation(db, project_id, version["id"], "prototype"),
        ),
        _artifact_state(
            db, project_id, version["id"], "prd", "PRD", bool(prd),
            f"文档 {prd.get('version')} · {len(prd.get('sections') or [])} 个章节 · {len(prd.get('screenshots') or [])} 张截图" if prd else "未生成",
            (prd or {}).get("updatedAt") or "", prd_issues,
            _artifact_digest(db, project_id, version, "prd"),
            _read_confirmation(db, project_id, version["id"], "prd"),
        ),
    ]
    return {
        "projectId": project["id"],
        "projectName": project["name"],
        "unitName": unit_name,
        "versionId": version["id"],
        "versionLabel": version["label"],
        "versionGoal": version.get("summary") or "",
        "generatedAt": _iso_now(),
        "sources": sources,
        "artifacts": artifacts,
        "model": dict(model) if isinstance(model, Mapping) else model,
        "prototypeAnnotationsEnabled": _get_setting(db, f"prototype_annotations:{project_id}") == "1",
    }


def confirm_delivery_artifact(
    db: sqlite3.Connection,
    project_id: str,
    version_id: str,
    kind: str,
    accepted_warning_ids: Iterable[str] | None = None,
    options: Mapping[str, Any] | None = None,
) -> None:
    """Confirm the current content as a human baseline.

    Any later content change makes the confirmation visibly stale.  Raises
    ``ValueError`` when the artifact is missing, has blockers, or has warnings
    that were not explicitly accepted via ``accepted_warning_ids``.
    """
    accepted_ids = list(accepted_warning_ids or [])
    opts = dict(options or {})
    version = next((item for item in _list_versions(db, project_id) if item["id"] == version_id), None)
    if not version:
        raise ValueError("版本不存在")
    reqs = requirements_for_version(db, project_id, version)
    details = [_get_requirement_detail(db, requirement["id"]) for requirement in reqs]
    if kind == "brp":
        issues = validate_brp(db, project_id, version, reqs, details, get_effective_brp_template(db, project_id))
    elif kind == "prototype":
        issues = validate_prototype(db, version, reqs)
    else:
        issues = validate_prd(db, project_id, version, reqs, details, get_active_delivery_template(db, project_id, "prd"))
    if kind == "brp":
        exists = bool(_get_brp(db, project_id, version.get("id")))
    elif kind == "prototype":
        exists = bool((_get_version_prototype(db, version.get("id")) or {}).get("html"))
    else:
        exists = bool(_get_prd(db, project_id, version.get("id")))
    if not exists:
        raise ValueError("尚未生成该产物，不能确认基线")
    blockers = [item for item in issues if item.get("severity") == "block"]
    if blockers:
        messages = "；".join(item.get("message", "") for item in blockers[:3])
        raise ValueError(f"仍有阻断项，不能确认基线：{messages}")
    warnings = [item for item in issues if item.get("severity") == "warn"]
    accepted_set = set(accepted_ids)
    unaccepted = [item for item in warnings if item.get("id") not in accepted_set]
    if unaccepted:
        messages = "；".join(item.get("message", "") for item in unaccepted[:3])
        raise ValueError(f"仍有 {len(unaccepted)} 项提示需人工确认接受后方可确认基线：{messages}")
    review = opts.get("review")
    review_issues = (review or {}).get("issues") if isinstance(review, Mapping) else []
    accepted_review_warnings = [
        item for item in (review_issues or [])
        if item.get("severity") == "warn" and item.get("id") in accepted_set
    ]
    confirmed: dict[str, Any] = {
        "digest": _artifact_digest(db, project_id, version, kind),
        "confirmedAt": _iso_now(),
        "acceptedWarnings": [item.get("id") for item in warnings],
        "acceptedDeterministicWarnings": [
            {"id": item.get("id"), "message": item.get("message")}
            for item in warnings if item.get("id") in accepted_set
        ],
        "acceptedReviewWarnings": accepted_review_warnings,
        "reviewModel": (review or {}).get("model") or "" if isinstance(review, Mapping) else "",
        "reviewDigest": (review or {}).get("digest") or "" if isinstance(review, Mapping) else "",
        "reviewReviewedAt": (review or {}).get("reviewedAt") or "" if isinstance(review, Mapping) else "",
        "localUserLabel": opts.get("localUserLabel") or "",
    }
    _set_setting(db, _confirmation_key(project_id, version["id"], kind), _dump_json(confirmed))


# ---------------------------------------------------------------------------
# Generation context
# ---------------------------------------------------------------------------

def build_generation_context(db: sqlite3.Connection, project_id: str, version_id: str) -> dict[str, Any]:
    """Assemble the model context for one version (requirements, docs, BRP, prototype)."""
    project = _get_project(db)
    if project.get("id") != project_id:
        raise ValueError("项目上下文不一致")
    version = next((item for item in _list_versions(db, project_id) if item["id"] == version_id), None)
    if not version:
        raise ValueError("版本不存在")
    unit_name = next((unit["name"] for unit in _list_business_units(db, project_id) if unit["id"] == version.get("businessUnitId")), None) or "未归属业务单元"
    reqs = requirements_for_version(db, project_id, version)
    details = [_get_requirement_detail(db, requirement["id"]) for requirement in reqs]
    requirements: list[dict[str, Any]] = []
    for requirement, detail in zip(reqs, details):
        requirements.append({
            "id": requirement["id"],
            "requirementNo": requirement.get("requirementNo") or "",
            "title": requirement["title"],
            "summary": requirement["summary"],
            "priority": requirement["priority"],
            "refineStatus": requirement["refineStatus"],
            "deliveryStatus": requirement["deliveryStatus"],
            "designStatus": requirement.get("designStatus") or "待确认",
            "points": [
                {
                    "id": point["id"],
                    "title": point["title"],
                    "detail": point["detail"],
                    "status": point["status"],
                    "versionLabel": point.get("versionLabel"),
                }
                for point in detail.get("points") or []
            ],
            "designLogic": detail.get("designLogic") or "",
            "designFlow": detail.get("designFlow") or "",
            "designFlows": detail.get("designFlows") or [],
            "designImpacts": [
                {"dimension": impact.get("dimension") or "", "detail": impact.get("detail") or "", "status": impact.get("status") or ""}
                for impact in detail.get("designImpacts") or []
            ],
            "documentIds": detail.get("documentIds") or [],
        })
    design_logic_by_id = {item["id"]: item.get("designLogic") or "" for item in requirements}
    existing = _existing_functionality_snapshot(
        db,
        project_id,
        version.get("businessUnitId"),
        " ".join(
            f"{requirement['title']} {requirement['summary']} {design_logic_by_id.get(requirement['id'], '')}"
            for requirement in reqs
        ),
    )
    brp = _get_brp(db, project_id, version.get("id"))
    prototype = _get_version_prototype(db, version.get("id"))
    brp_content = (brp or {}).get("content") or ""
    brp_excerpt = re.sub(r"^#\s+[^\n]*\n+", "", brp_content)[:4500] if brp_content else ""
    return {
        "project": project,
        "unitName": unit_name,
        "version": version,
        "requirements": requirements,
        "documents": _selected_documents(db, project_id, version, details),
        "existingFunctionality": {
            "summary": (existing.get("summary") or "")[:3000],
            "matches": [describe_existing_feature_match(match) for match in (existing.get("matches") or [])[:8]],
            "indexedRepositories": sum(1 for repository in existing.get("repositories") or [] if repository.get("indexed")),
        },
        "brpExcerpt": brp_excerpt or "",
        "prototype": {
            "exists": bool(prototype and prototype.get("html")),
            "screens": (prototype or {}).get("screens", [])[:60] if prototype else [],
            "generatedAt": (prototype or {}).get("generatedAt") or "",
        },
    }


# ---------------------------------------------------------------------------
# Prompts and model-output parsing / preflight
# ---------------------------------------------------------------------------

_BRP_SYSTEM_PROMPT = """你是个人产品工作台的版本变更业务说明负责人。输出的是当前版本（以输入版本范围为准）的业务需求基线（BRP），不是全产品手册。
规则：
1. 只依据输入中的版本目标、当前版本需求与需求点、关联文档、需求设计、已有功能摘要。事实必须回链：[来源: REQ:需求ID]、[来源: DOC:文档标题]、[来源: CODE:库名或模块名]。缺关键依据写 [TODO: 待确认：缺什么]，禁止编造角色、场景、权限、数字、流程或承诺。
2. BRP 与 PRD 使用同一套章节与格式，但 BRP 必须是纯文字业务说明：不得写页面布局、控件细节、接口实现、市场规模或商业预测，不得包含原型截图、图片或界面引用。
3. 必须逐条覆盖当前版本需求和需求点，并说明本版本变更；保留来源之间的约束与冲突，不抹平。
4. 格式服从项目模板：项目启用自定义模板时严格按模板的章节标题与顺序输出；未启用自定义模板时使用系统初始化模板（见下）。系统初始化模板：一级章节依次为「一、适用范围」「二、业务背景」「三、限制条件」「四、需求实现」；「四、需求实现」下依次组织「1. 整体流程图」「2. 功能性需求」（按功能模块 2.1、2.2… 展开，每个模块包含 2.x.1 功能流程图、2.x.2 功能需求描述、2.x.3 优先级、2.x.4 功能属性说明）、「3. 非功能性需求」「4. 安全需求」「5. 标准规范需求」「6. 接口需求」「7. 其他要求」；标注可选的章节本期不涉及时可省略或写“本期不涉及”。
5. 适用范围写适用用户群与业务场景；业务背景写现状（As-Is，含现有功能与原逻辑）、问题与目标；限制条件写本期不做、约束、假设与依赖；需求实现写清业务流程（纯文字步骤或表格）、功能规则、字段口径、状态流转、边界与异常、角色与权限、优先级与接口需求。不要为了填满可选章节而编造。
6. 流程图、状态流转用编号步骤或表格文字描述；规则、字段口径、计算方式、校验与优先级用清单或表格写清，保证可验证。纯文字不等于可以省略结构化的口径与规则。
7. 只输出 Markdown 文档，不要解释或代码围栏。以 `# {项目名} · 版本 {版本号} BRP` 作为一级标题；按模板或默认章节使用二级标题（如 `## 一、适用范围`）。
8. 缺依据的仅限与本次变更核心规则直接相关的缺口写 [TODO: 待确认：...]；不相关的可选栏目直接省略，不制造 TODO。"""

_PRD_SYSTEM_PROMPT = """你是个人产品工作台的版本变更交付规格负责人。输出的是当前版本（以输入版本范围为准）的 PRD，不是全量产品手册。只承接与当前版本变化直接相关的业务基线、需求设计、文档与版本原型。
规则：
1. 只能依据输入中的 BRP、当前版本需求与需求点、需求设计、关联文档、已有功能摘要。事实、规则、数据、权限必须回链：[来源: REQ:需求ID]、[来源: BRP:章节]、[来源: DOC:文档标题]、[来源: CODE:库名]。缺关键资料标 [TODO: 待确认：...]，禁止编造字段、接口、权限、指标、性能阈值或上线结论。
2. 每条输入需求及其每个需求点必须出现在 PRD 中并可追踪，不得遗漏或合并不见。需求点有版本归属时优先尊重。
3. 以当前版本为边界组织内容，不重写全产品存量。文档按项目模板的章节与顺序组织；未启用自定义模板时使用系统初始化模板：一级章节依次为「一、适用范围」「二、业务背景」「三、限制条件」「四、需求实现」；「四、需求实现」下依次组织「1. 整体流程图」「2. 功能性需求」「3. 非功能性需求（可选）」「4. 安全需求（可选）」「5. 标准规范需求（可选）」「6. 接口需求」「7. 其他要求（可选）」。
4. 「四、需求实现」的具体格式：
   - 整体流程图：1.1 功能说明、1.2 业务流程图、1.3 各类型流程说明；流程用编号步骤或表格文字描述。
   - 功能性需求：按功能模块 2.1、2.2… 展开，每个模块包含 2.x.1 功能流程图、2.x.2 功能需求描述、2.x.3 优先级、2.x.4 功能属性说明。功能需求描述按需覆盖：主页面查询条件（表：查询条件 | 控件 | 匹配方式 | 说明）、列表字段（表：列表字段 | 说明）、操作按钮（表：操作按钮 | 位置 | 可用条件 / 说明）、子页面与字段口径（表：字段 | 口径）、校验规则（表：校验项 | 规则 | 不通过时）、状态与流转（表：状态 | 可执行操作 | 流转）。
   - 优先级：表（功能点 | 优先级 | 说明）；功能属性说明：写清规则、口径、流程、权限、数据来源与例外。
   - 非功能性需求（可选）：可靠性、性能要求、易用性等；安全需求（可选）、标准规范需求（可选）、其他要求（可选）本期不涉及时可省略或写“本期不涉及”。
   - 接口需求：硬件接口、软件接口（表：接口 | 说明）；本期不涉及写“本期不涉及”，不编造接口。
5. 截图以当前版本原型为准，界面需求在正文用 [原型截图：{screenTitle}] 标注，由工作台后续绑定；无界面或本期不涉及可不用截图，不编造 UI 或后端能力。
6. 只输出合法 JSON 对象，不要 Markdown 代码围栏或解释：
{"title":"版本号 + PRD 标题","version":"v1.0","sections":[{"id":"s1","title":"...","body":"Markdown 正文，可为空","sourceRefs":["REQ:需求ID"],"requirementPointIds":["需求点ID"],"openQuestions":["待确认问题"]}]}
7. 有项目模板时按项目模板的标题与顺序输出；无模板时系统初始化模板的 sections 为四个一级章节（适用范围、业务背景、限制条件、需求实现），每个一级章节的正文用 Markdown 子标题与表格承载上述子结构；至少要有需求实现（功能性需求、规则、异常与验收）。
8. 在适用的功能需求章节按需求逐条写清：需求点、规则、边界与异常、来源；模板涉及的表格按模块给出，不涉及的项写“本期不涉及”，不要编造；若模板提供追溯矩阵，用表格列出 需求ID | 需求点 | 页面/截图 | 验收项 | 来源。"""


def _template_instruction(kind: str, template: Mapping[str, Any] | None) -> str:
    if not template:
        return ""
    sections = [
        section for section in (template.get("sections") or [])
        if kind != "BRP" or not is_screenshot_template_section(str(section.get("title") or ""))
    ]
    titles = "\n".join(
        f"{'##' if kind == 'BRP' else f'{index + 1}.'} {section.get('title', '')}"
        f"{'（可选，可留空或省略）' if section.get('required') is False else ''}"
        for index, section in enumerate(sections)
    )
    inherited = "（BRP 未单独上传模板，沿用 PRD 格式并排除截图章节）" if kind == "BRP" and str(template.get("name") or "").startswith("沿用 PRD 格式") else ""
    directive = (
        "BRP 请按这些章节标题输出（保持纯文字，不包含截图或图片；截图相关章节已排除）；标为可选的章节可留空或省略，不要编造。"
        if kind == "BRP"
        else "PRD 的 sections 请按以上标题与顺序输出，正文按下方模板子结构组织；标为可选的章节可留空或省略，不要编造。"
    )
    outline = template.get("outline") or []
    outline_lines: list[str] = []
    for item in outline:
        if not isinstance(item, Mapping):
            continue
        level = int(item.get("level") or 2)
        indent = "  " * max(0, min(level - 2, 3))
        suffix = "（可选，可留空或省略）" if item.get("required") is False else ""
        outline_lines.append(f"{indent}- {item.get('title', '')}{suffix}")
    outline_block = (
        "\n模板正文子结构（按此层级组织；标注可选的子章节可留空或省略，本期不涉及可写“本期不涉及”）：\n"
        + "\n".join(outline_lines)
    ) if outline_lines else ""
    table_headers = [
        row for row in (template.get("tableHeaders") or [])
        if isinstance(row, (list, tuple)) and len(row) > 1
    ]
    table_block = (
        "\n模板表格列参考（仅沿用列结构与格式，不代表业务事实或数据）：\n"
        + "\n".join("- " + " | ".join(str(cell) for cell in row) for row in table_headers[:12])
    ) if table_headers else ""
    terminology = template.get("terminology") or []
    term_line = f"\n模板术语参考（仅术语，不是事实）：{'、'.join(str(term) for term in terminology)}" if terminology else ""
    return (
        f"\n\n【本项目专用格式，优先于上文默认章节建议】项目启用格式「{template.get('name')} v{template.get('version')}」{inherited}：\n"
        f"{titles}\n{directive}{outline_block}{table_block}必须逐条覆盖当前版本需求、需求点，写清核心规则、异常与可验证的验收口径。{term_line}"
    )


def _format_template_block(template: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if not template:
        return None
    return {
        "name": template.get("name"),
        "version": template.get("version"),
        "sections": [section.get("title") for section in (template.get("sections") or [])],
    }


def build_brp_messages(
    context: Mapping[str, Any],
    template: Mapping[str, Any] | None = None,
    model_input: Mapping[str, Any] | None = None,
) -> list[dict[str, str]]:
    """Build the system/user chat messages for BRP model generation."""
    payload = {
        "task": "基于以下版本上下文生成版本级 BRP 业务基线",
        "context": context if model_input is None else model_input,
        "formatTemplate": _format_template_block(template),
    }
    return [
        {"role": "system", "content": f"{_BRP_SYSTEM_PROMPT}{_template_instruction('BRP', template)}"},
        {"role": "user", "content": _dump_json(payload)},
    ]


def build_prd_messages(context: Mapping[str, Any], template: Mapping[str, Any] | None = None) -> list[dict[str, str]]:
    """Build the system/user chat messages for PRD model generation."""
    payload = {
        "task": "基于以下 BRP、版本需求点、需求设计与版本原型生成交付 PRD",
        "context": context,
        "formatTemplate": _format_template_block(template),
    }
    return [
        {"role": "system", "content": f"{_PRD_SYSTEM_PROMPT}{_template_instruction('PRD', template)}"},
        {"role": "user", "content": _dump_json(payload)},
    ]


def _string_list(value: Any) -> list[str]:
    result: list[str] = []
    for entry in value:
        text = _js_trim(_js_to_string(entry))
        if text:
            result.append(text)
    return result


def parse_model_prd(raw: str) -> dict[str, Any]:
    """Parse/strictly normalize a model PRD JSON reply (raises ValueError)."""
    text = str(raw or "").strip()
    fence = re.match(r"^```(?:json)?\s*(.*?)\s*```$", text, re.IGNORECASE | re.DOTALL)
    if fence:
        text = fence.group(1).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("模型没有返回可解析的 PRD JSON")
    try:
        parsed = json.loads(text[start:end + 1])
    except Exception:
        raise ValueError("模型返回的 PRD JSON 格式无效，请重试或更换模型") from None
    obj = parsed if isinstance(parsed, dict) else {}
    raw_sections = obj.get("sections")
    if not isinstance(raw_sections, list) or len(raw_sections) < 1:
        raise ValueError("模型返回的 PRD 缺少有效章节")
    sections: list[dict[str, Any]] = []
    for index, item in enumerate(raw_sections):
        section = item if isinstance(item, dict) else {}
        title = _js_trim(_js_to_string(section.get("title") or ""))
        body = section.get("body").strip() if isinstance(section.get("body"), str) else ""
        if not title:
            raise ValueError(f"模型返回的 PRD 第 {index + 1} 个章节标题为空")
        section_id = section.get("id") or f"s{index + 1}"
        normalized: dict[str, Any] = {"id": _js_to_string(section_id), "title": title, "body": body}
        for key in ("sourceRefs", "requirementPointIds", "openQuestions"):
            if isinstance(section.get(key), list):
                normalized[key] = _string_list(section[key])
        sections.append(normalized)
    title = _js_trim(_js_to_string(obj.get("title") or "")) or "版本 PRD"
    version = _js_trim(_js_to_string(obj.get("version") or "")) or "v1.0"
    return {"title": title, "version": version, "sections": sections}


def preflight_brp_draft(
    context: Mapping[str, Any], markdown: str, template: Mapping[str, Any] | None = None
) -> list[str]:
    """Hard preflight for a model BRP before it may replace the persisted draft."""
    errors: list[str] = []
    headings = _heading_texts(markdown)
    if template:
        for title in _template_missing_sections(headings, template):
            errors.append(f"缺少项目模板章节：{title}")
    else:
        for section in _missing_sections(headings, _REQUIRED_BRP_SECTIONS):
            errors.append(f"缺少必需章节：{section['label']}")
    for requirement in context.get("requirements") or []:
        identifier = requirement.get("requirementNo") or requirement.get("id") or ""
        if requirement.get("title", "") not in markdown and identifier not in markdown:
            errors.append(f"未覆盖版本需求：{requirement.get('title', '')}")
    if re.search(r"市场规模|市场份额|竞品分析|TAM|SAM|SOM", markdown):
        errors.append("出现内部交付 BRP 不允许的市场分析 / 商业预测内容")
    if len(re.sub(r"\s", "", markdown)) < 80:
        errors.append("正文过短")
    return errors


def preflight_prd_draft(
    context: Mapping[str, Any], draft: Mapping[str, Any], template: Mapping[str, Any] | None = None
) -> list[str]:
    """Hard preflight for a model PRD before persistence, screenshots or confirmation."""
    errors: list[str] = []
    sections = draft.get("sections") or []
    titles = [section.get("title") or "" for section in sections]
    if template:
        for title in _template_missing_sections(titles, template):
            errors.append(f"缺少项目模板章节：{title}")
    else:
        for section in _missing_sections(titles, _REQUIRED_PRD_SECTIONS):
            errors.append(f"缺少必需章节：{section['label']}")
    body = "\n\n".join(f"## {section.get('title', '')}\n\n{section.get('body') or ''}" for section in sections)
    for requirement in context.get("requirements") or []:
        identifier = requirement.get("requirementNo") or requirement.get("id") or ""
        if requirement.get("title", "") not in body and identifier not in body:
            errors.append(f"未覆盖版本需求：{requirement.get('title', '')}")
        for point in requirement.get("points") or []:
            if point.get("title", "") not in body:
                errors.append(f"未覆盖需求点：{requirement.get('title', '')} / {point.get('title', '')}")
    if len(re.sub(r"\s", "", body)) < 120:
        errors.append("PRD 正文过短")
    return errors


def strip_model_markdown_fence(raw: str) -> str:
    """Remove a surrounding ``` / ```markdown fence from model Markdown output."""
    trimmed = str(raw or "").strip()
    fence = re.match(r"^```(?:markdown|md)?\s*(.*?)\s*```$", trimmed, re.IGNORECASE | re.DOTALL)
    return (fence.group(1) if fence else trimmed).strip()


# ---------------------------------------------------------------------------
# Local (offline) deterministic drafts
# ---------------------------------------------------------------------------

def build_local_brp_draft(context: Mapping[str, Any], brp_excerpt: str | None = None) -> str:
    """Offline deterministic BRP used when no model is configured (never AI output)."""
    project = context.get("project") or {}
    unit_name = context.get("unitName") or ""
    version = context.get("version") or {}
    requirements = context.get("requirements") or []
    existing = context.get("existingFunctionality") or {}
    lines: list[str] = [
        f"# {project.get('name', '')} · 版本 {version.get('label', '')} BRP", "",
        f"> 版本：{unit_name} / {version.get('label', '')} · 本地结构化草稿（未调用模型）· 纯文字业务基线", "",
    ]
    lines.extend(["## 一、适用范围", ""])
    lines.append(f"- 适用项目 / 业务单元 / 版本：{project.get('name', '')} / {unit_name} / {version.get('label', '')}")
    lines.append("- 适用用户群与角色：[TODO: 待确认：补充本版本涉及的业务角色与权限边界。]")
    if requirements:
        lines.append("- 适用业务场景：")
        lines.extend(f"  - {requirement.get('title', '')}" for requirement in requirements)
    else:
        lines.append("- 适用业务场景：当前版本尚未关联需求。")
    lines.append("")
    lines.extend(["## 二、业务背景", ""])
    lines.append(project.get("summary") or "[TODO: 待确认：项目背景补充。]")
    lines.append("")
    lines.append(version.get("summary") or "[TODO: 待确认：版本目标补充。]")
    if existing.get("indexedRepositories") or existing.get("summary"):
        lines.extend(["", "### 现有功能与原逻辑（As-Is）", ""])
        lines.append((existing.get("summary") or "未提供已有功能与原逻辑补充。")[:3000])
        if existing.get("matches"):
            lines.extend(f"- 已有功能参考：{match}" for match in existing["matches"][:6])
    lines.append("")
    lines.extend(["## 三、限制条件", ""])
    lines.append("- 本期范围：仅覆盖下列需求与需求点，不自动把未列入本版本的内容视为承诺。")
    lines.extend(f"  - {requirement.get('title', '')}（{requirement.get('priority', '')}）" for requirement in requirements)
    lines.append("- 不在本期范围 / 约束 / 假设 / 依赖：[TODO: 待确认：补充本期不做项、约束与外部依赖。]")
    lines.append("- 纯文字 BRP：不包含页面布局、控件细节、接口实现、原型截图或商业化市场分析预测。")
    lines.append("")
    lines.extend(["## 四、需求实现", "", "### 1. 整体流程图", "", "#### 1.1 功能说明", ""])
    lines.append(
        "本版本按需求范围实现以下业务能力："
        + "、".join(str(requirement.get("title", "")) for requirement in requirements) + "。"
    )
    lines.extend(["", "#### 1.2 业务流程图", ""])
    with_flow = [req for req in requirements if req.get("designFlows") or req.get("designFlow")]
    if with_flow:
        for requirement in with_flow:
            steps = requirement.get("designFlows") or [requirement.get("designFlow") or ""]
            lines.append(f"{requirement.get('title', '')}：")
            lines.extend(f"{index + 1}. {step}" for index, step in enumerate(step for step in steps if step))
            lines.append("")
    else:
        lines.extend(["[TODO: 待确认：补充端到端业务流程步骤。]", ""])
    lines.extend(["#### 1.3 各类型流程说明", "", "| 业务类型 | 流程说明 | 来源 |", "| --- | --- | --- |"])
    for requirement in requirements:
        steps = requirement.get("designFlows") or ([requirement.get("designFlow")] if requirement.get("designFlow") else [])
        flow_text = " → ".join(str(step) for step in steps if step) or "[TODO: 待确认]"
        lines.append(f"| {requirement.get('title', '')} | {flow_text} | [来源: REQ:{requirement.get('id', '')}] |")
    lines.append("")
    lines.extend(["### 2. 功能性需求", ""])
    for index, requirement in enumerate(requirements, 1):
        points = requirement.get("points") or []
        lines.extend([f"#### 2.{index} {requirement.get('title', '')}", "", f"##### 2.{index}.1 功能流程图", ""])
        steps = requirement.get("designFlows") or ([requirement.get("designFlow")] if requirement.get("designFlow") else [])
        if steps:
            lines.extend(f"{step_index + 1}. {step}" for step_index, step in enumerate(step for step in steps if step))
        else:
            lines.append("[TODO: 待确认：补充本模块业务流程步骤。]")
        lines.extend(["", f"##### 2.{index}.2 功能需求描述", ""])
        lines.append(f"- 需求编号：{requirement.get('requirementNo') or requirement.get('id', '')}")
        lines.append(f"- 需求说明：{requirement.get('summary') or '[TODO: 待确认：需求背景、目标与边界]'}")
        if points:
            lines.append("- 需求点：")
            for point in points:
                detail = point.get("detail") or ""
                lines.append(f"  - {point.get('title', '')}{f'：{detail}' if detail else ''}")
        else:
            lines.append("- 需求点：[TODO: 待确认：该需求尚未拆解为可独立验收的需求点]")
        rules_text = requirement.get("designLogic")
        if not rules_text and requirement.get("designImpacts"):
            rules_text = "\n".join(
                f"- {impact.get('dimension', '')}：{impact.get('detail', '')}（{impact.get('status', '')}）"
                for impact in requirement.get("designImpacts") or []
            )
        lines.append(f"- 业务规则与口径：{rules_text or '[TODO: 待确认：补充业务规则、字段口径与例外。]'}")
        lines.extend(["", f"##### 2.{index}.3 优先级", "", "| 功能点 | 优先级 | 说明 |", "| --- | --- | --- |"])
        lines.append(f"| {requirement.get('title', '')} | {requirement.get('priority', '')} | [来源: REQ:{requirement.get('id', '')}] |")
        lines.extend(["", f"##### 2.{index}.4 功能属性说明", "", "| 属性 | 说明 |", "| --- | --- |"])
        lines.append(f"| 业务规则 | {requirement.get('designLogic') or '[TODO: 待确认]'} |")
        for impact in requirement.get("designImpacts") or []:
            lines.append(f"| {impact.get('dimension', '')} | {impact.get('detail', '')}（{impact.get('status', '')}） |")
        lines.append(f"| 来源 | [来源: REQ:{requirement.get('id', '')}] |")
        lines.append("")
    lines.extend([
        "### 3. 非功能性需求（可选）", "", "本期未提供可靠性、性能要求与易用性补充；如不涉及可写“本期不涉及”，不虚构阈值。", "",
        "### 4. 安全需求（可选）", "", "本期未提供安全需求补充；如不涉及可写“本期不涉及”。", "",
        "### 5. 标准规范需求（可选）", "", "本期未提供标准规范需求补充；如不涉及可写“本期不涉及”。", "",
        "### 6. 接口需求", "", "#### 6.1 硬件接口", "", "本期未提供硬件接口需求；如不涉及写“本期不涉及”，不编造接口。", "",
        "#### 6.2 软件接口", "", "本期未提供软件接口需求；如不涉及写“本期不涉及”，不编造接口。", "",
        "### 7. 其他要求（可选）", "", "本期未提供其他要求补充；如不涉及可写“本期不涉及”。", "",
    ])
    return "\n".join(lines)


def build_local_prd_draft(db: sqlite3.Connection, context: Mapping[str, Any]) -> dict[str, Any]:
    """Offline deterministic PRD composed from the same facts (explicitly a local draft)."""
    project = context.get("project") or {}
    unit_name = context.get("unitName") or ""
    version = context.get("version") or {}
    requirements = context.get("requirements") or []
    existing = _get_prd(db, project.get("id", ""), version.get("id", ""))
    brp = str(context.get("brpExcerpt") or "").strip()

    def flow_steps(requirement: Mapping[str, Any]) -> list[str]:
        flows = requirement.get("designFlows") or []
        if flows:
            return [str(step) for step in flows if step]
        if requirement.get("designFlow"):
            return [str(requirement.get("designFlow"))]
        return []

    scope_lines = [
        f"- 适用项目 / 业务单元 / 版本：{project.get('name', '')} / {unit_name} / {version.get('label', '')}",
        "- 适用用户群：[TODO: 待确认：补充本版本涉及的业务角色与权限边界。]",
    ]
    if requirements:
        scope_lines.append("- 适用业务场景：")
        scope_lines.extend(f"  - {requirement.get('title', '')}" for requirement in requirements)
    else:
        scope_lines.append("- 适用业务场景：当前版本尚未关联需求。")

    background_lines = [
        project.get("summary") or "[TODO: 待确认：项目背景补充。]",
        "",
        version.get("summary") or "[TODO: 待确认：版本目标补充。]",
    ]
    if brp:
        background_lines.extend([
            "", "### BRP 承接（当前版本业务基线）", "",
            "> " + re.sub(r"\n+", "\n> ", brp),
            "", f"来源：[来源: BRP:版本 {version.get('label', '')}]",
        ])

    constraint_lines = [
        "- 本期范围：仅覆盖下列需求与需求点，不自动把未列入本版本的内容视为承诺。",
    ]
    constraint_lines.extend(f"  - {requirement.get('title', '')}（{requirement.get('priority', '')}）" for requirement in requirements)
    constraint_lines.extend([
        "- 不在本期范围 / 约束 / 假设 / 依赖：[TODO: 待确认：补充本期不做项、约束与外部依赖。]",
        "- 金额 / 数值精度与编码规范以项目模板与平台规范为准；未确认时按 [TODO: 待确认] 标注。",
    ])

    implementation: list[str] = ["### 1. 整体流程图", "", "#### 1.1 功能说明", ""]
    implementation.append(
        "本版本按需求范围实现以下业务能力："
        + "、".join(str(requirement.get("title", "")) for requirement in requirements) + "。"
    )
    implementation.extend(["", "#### 1.2 业务流程图", ""])
    with_flow = [requirement for requirement in requirements if flow_steps(requirement)]
    if with_flow:
        for requirement in with_flow:
            implementation.append(f"{requirement.get('title', '')}：")
            implementation.extend(f"{index + 1}. {step}" for index, step in enumerate(flow_steps(requirement)))
            implementation.append("")
    else:
        implementation.extend(["[TODO: 待确认：补充端到端业务流程步骤。]", ""])
    implementation.extend(["#### 1.3 各类型流程说明", "", "| 业务类型 | 流程说明 | 来源 |", "| --- | --- | --- |"])
    for requirement in requirements:
        flow_text = " → ".join(flow_steps(requirement)) or "[TODO: 待确认]"
        implementation.append(f"| {requirement.get('title', '')} | {flow_text} | [来源: REQ:{requirement.get('id', '')}] |")
    implementation.extend(["", "### 2. 功能性需求", ""])
    for index, requirement in enumerate(requirements, 1):
        points = requirement.get("points") or []
        implementation.extend([
            f"#### 2.{index} {requirement.get('title', '')}", "",
            f"##### 2.{index}.1 功能流程图", "",
        ])
        steps = flow_steps(requirement)
        if steps:
            implementation.extend(f"{step_index + 1}. {step}" for step_index, step in enumerate(steps))
        else:
            implementation.append("[TODO: 待确认：补充本模块业务流程步骤。]")
        implementation.extend(["", f"##### 2.{index}.2 功能需求描述", ""])
        implementation.append(f"- 需求编号：{requirement.get('requirementNo') or requirement.get('id', '')}")
        implementation.append(f"- 需求说明：{requirement.get('summary') or '[TODO: 待确认：需求说明]'}")
        if points:
            implementation.append("- 需求点：")
            for point in points:
                detail = point.get("detail") or ""
                implementation.append(f"  - {point.get('title', '')}{f'：{detail}' if detail else ''}")
        else:
            implementation.append("- 需求点：[TODO: 待确认：尚未拆解需求点，请补全功能规则、字段与验收。]")
        implementation.extend([
            "",
            "| 查询条件 | 控件 | 匹配方式 | 说明 |",
            "| --- | --- | --- | --- |",
            f"| [TODO: 待确认：查询条件] | [TODO: 待确认：控件] | [TODO: 待确认：匹配方式] | 需求「{requirement.get('title', '')}」 |",
            "",
            "| 列表字段 | 说明 |",
            "| --- | --- |",
            f"| [TODO: 待确认：列表字段] | 需求「{requirement.get('title', '')}」的列表口径 |",
            "",
            "| 操作按钮 | 位置 | 可用条件 / 说明 |",
            "| --- | --- | --- |",
            "| [TODO: 待确认：操作按钮] | [TODO: 待确认：位置] | 按状态与权限控制 |",
            "",
            "| 字段 | 口径 |",
            "| --- | --- |",
            f"| [TODO: 待确认：关键字段] | {requirement.get('designLogic') or '[TODO: 待确认：字段口径与计算规则]'} |",
            "",
            "| 校验项 | 规则 | 不通过时 |",
            "| --- | --- | --- |",
            "| [TODO: 待确认：校验项] | [TODO: 待确认：校验规则] | [TODO: 待确认：提示与停留位置] |",
            "",
            "| 状态 | 可执行操作 | 流转 |",
            "| --- | --- | --- |",
            "| [TODO: 待确认：状态] | [TODO: 待确认：操作] | [TODO: 待确认：流转] |",
            "",
            f"界面截图：[原型截图：{requirement.get('title', '')}]",
            "",
            f"来源：[来源: REQ:{requirement.get('id', '')}]",
            "",
            f"##### 2.{index}.3 优先级", "",
            "| 功能点 | 优先级 | 说明 |",
            "| --- | --- | --- |",
            f"| {requirement.get('title', '')} | {requirement.get('priority', '')} | [来源: REQ:{requirement.get('id', '')}] |",
            "",
            f"##### 2.{index}.4 功能属性说明", "",
            f"- 业务规则：{requirement.get('designLogic') or '[TODO: 待确认：业务规则、状态流转与边界条件。]'}",
        ])
        for impact in requirement.get("designImpacts") or []:
            implementation.append(f"- {impact.get('dimension', '')}：{impact.get('detail', '')}（{impact.get('status', '')}）")
        implementation.extend([
            "- 异常与恢复：[TODO: 待确认：无权限、校验失败、重复提交、结果未知时的恢复与提示。]",
            f"- 来源：[来源: REQ:{requirement.get('id', '')}]",
            "",
        ])
    implementation.extend([
        "### 3. 非功能性需求（可选）", "", "本期未提供可靠性、性能要求与易用性补充；如不涉及可写“本期不涉及”，不虚构 SLA、QPS 或数据量。", "",
        "### 4. 安全需求（可选）", "", "本期未提供安全需求补充；如不涉及可写“本期不涉及”。", "",
        "### 5. 标准规范需求（可选）", "", "本期未提供标准规范需求补充；如不涉及可写“本期不涉及”。", "",
        "### 6. 接口需求", "", "#### 6.1 硬件接口", "", "本期未提供硬件接口需求；如不涉及写“本期不涉及”，不编造接口。", "",
        "#### 6.2 软件接口", "", "| 接口 | 说明 |", "| --- | --- |", "| [TODO: 待确认：接口] | [TODO: 待确认：接口说明] |", "",
        "### 7. 其他要求（可选）", "", "本期未提供其他要求补充；如不涉及可写“本期不涉及”。", "",
    ])
    sections = [
        {"id": "s1", "title": "一、适用范围", "body": "\n".join(scope_lines)},
        {"id": "s2", "title": "二、业务背景", "body": "\n".join(background_lines)},
        {"id": "s3", "title": "三、限制条件", "body": "\n".join(constraint_lines)},
        {"id": "s4", "title": "四、需求实现", "body": "\n".join(implementation)},
    ]
    return {
        "title": f"版本 {version.get('label', '')} PRD",
        "version": (existing or {}).get("version") or "v1.0",
        "sections": sections,
    }


def delivery_model_summary(config: Mapping[str, Any], configured: bool) -> dict[str, Any]:
    """Summarize the active model like ``deliveryModelSummary`` (never exposes keys)."""
    profiles = config.get("profiles") or []
    active_id = config.get("profileId") or config.get("selectedModelId")
    active = next((profile for profile in profiles if isinstance(profile, Mapping) and profile.get("id") == active_id), None)
    if config.get("provider") == "demo":
        name = "演示模式（本地结构化草稿）"
    else:
        name = (active or {}).get("name") or config.get("model") or "已配置模型"
    return {
        "provider": config.get("provider"),
        "model": config.get("model"),
        "name": name,
        "configured": configured,
    }


def clean_plain_text(value: str) -> str:
    """Inline-Markdown-stripped plain text (used for titles / exports)."""
    return strip_markdown_inline(value).strip()


# ---------------------------------------------------------------------------
# Semantic review (deliveryReview.ts)
# ---------------------------------------------------------------------------

_REVIEW_RULES = """请只从以下审查维度报告问题：
- unsupported_claim：没有来源支撑的事实、数字、权限、角色、承诺或接口；来源无法支持该表述。
- missing_requirement_point：版本需求或需求点没有进入产物，或仅在标题出现但规则/验收不可操作。
- contradiction：与输入需求、需求点、设计确认或 BRP 的明确内容矛盾；同一字段 / 状态 / 权限前后不一致。
- missing_rule_path：关键业务规则缺少触发条件、校验、权限、状态变化、失败提示或恢复路径。
- untestable_acceptance：验收标准空泛、无法判断通过 / 不通过，或未覆盖主要异常。
- scope_creep：把建议、假设或演示默认值写成已确认政策；BRP 进入页面控件与布局细节或市场分析。
- cross_artifact_mismatch：PRD 未承接 BRP 关键业务规则，或 PRD 的界面要求没有对应版本原型页面 / 状态。
- stale_or_pending：应标 TODO / 待确认而未标，或把模板示例当作当前业务事实。
不要为了凑数量报告问题；没有证据就不报。不得虚构上下文不存在的问题。"""


def empty_delivery_review() -> dict[str, Any]:
    """Initial semantic review state (``not_run``)."""
    return {"status": "not_run", "reviewedAt": "", "model": "", "digest": "", "issues": [], "blockCount": 0, "warnCount": 0}


def build_semantic_review_messages(
    kind: str,
    context: Mapping[str, Any],
    draft: Any,
    deterministic_issues: list[str],
    template: Mapping[str, Any] | None = None,
) -> list[dict[str, str]]:
    """Build the independent semantic-review chat messages (BRP or PRD only)."""
    if kind == "prototype":
        raise ValueError("原型语义审查不在模型审查范围内，请使用结构与覆盖校验")
    system = (
        "你是独立的产品交付物语义审查员。你不改写产物、不补写需求，只返回 JSON 问题清单。\n"
        f"{_REVIEW_RULES}\n"
        "严重级别：block = 会误导研发实现或造成明显错误，必须修复；warn = 质量不足但不阻止人工确认。\n"
        "输出严格 JSON：{\"summary\":\"一句话审查结论\",\"issues\":[{\"ruleId\":\"...\",\"severity\":\"block|warn\",\"sectionTitle\":\"所在章节标题\",\"quote\":\"逐字摘自产物的原文片段，最多 160 字\",\"reason\":\"为什么是问题及依据\",\"suggestion\":\"最小修改建议\"}]}\n"
        "若没有发现问题，issues 必须为空数组。不要输出 Markdown。"
    )
    template_block = (
        {
            "name": template.get("name"),
            "version": template.get("version"),
            "requiredSections": [section.get("title") for section in (template.get("sections") or [])],
        }
        if template
        else None
    )
    user = _dump_json({
        "artifactKind": str(kind).upper(),
        "reviewTask": (
            "审查版本级 BRP 业务基线：是否事实有来源、覆盖全部需求与需求点、规则与验收可执行，是否越界写页面细节或市场分析。"
            if kind == "brp"
            else "审查 PRD：是否承接 BRP、覆盖需求与需求点、权限/状态/异常/验收可执行，是否与上下文和版本原型矛盾。"
        ),
        "formatTemplate": template_block,
        "deterministicValidationAlreadyReported": deterministic_issues,
        "sourceContext": context,
        "draft": draft,
    })
    return [{"role": "system", "content": system}, {"role": "user", "content": user}]


def _clean_field(value: Any, max_length: int = 500) -> str:
    if not isinstance(value, str):
        return ""
    return re.sub(r"\s+", " ", value).strip()[:max_length]


def parse_semantic_review_result(raw: str) -> dict[str, Any]:
    """Parse a fenced/unfenced JSON review; unknown severities downgrade to ``warn``."""
    stripped = str(raw or "").strip()
    stripped = re.sub(r"^```(?:json)?\s*", "", stripped, count=1, flags=re.IGNORECASE)
    stripped = re.sub(r"\s*```$", "", stripped, count=1)
    start = stripped.find("{")
    end = stripped.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("语义审查没有返回可解析的 JSON")
    try:
        obj = json.loads(stripped[start:end + 1])
    except Exception:
        raise ValueError("语义审查返回的 JSON 无法解析，原草稿未被修改") from None
    if not isinstance(obj, dict) or not isinstance(obj.get("issues"), list):
        raise ValueError("语义审查返回缺少 issues 数组")
    issues: list[dict[str, Any]] = []
    for index, item in enumerate(obj["issues"][:30]):
        if not isinstance(item, dict):
            item = {}
        reason = _clean_field(item.get("reason"), 600)
        if not reason:
            continue
        rule_id = re.sub(r"[^a-zA-Z0-9_-]", "_", _clean_field(item.get("ruleId"), 60)) or "semantic_issue"
        severity = "block" if item.get("severity") == "block" else "warn"
        issues.append({
            "id": f"review-{index + 1}-{rule_id}",
            "ruleId": rule_id,
            "severity": severity,
            "sectionTitle": _clean_field(item.get("sectionTitle"), 100),
            "quote": _clean_field(item.get("quote"), 180),
            "reason": reason,
            "suggestion": _clean_field(item.get("suggestion"), 500),
        })
    return {"summary": _clean_field(obj.get("summary"), 300), "issues": issues}


def _review_key(project_id: str, version_id: str, kind: str) -> str:
    return f"delivery_review:{project_id}:{version_id}:{kind}"


def save_semantic_review(
    db: sqlite3.Connection, project_id: str, version_id: str, kind: str, digest: str,
    model: str, issues: list[dict[str, Any]],
) -> None:
    """Persist semantic review issues for an artifact digest (settings table)."""
    stored = {"digest": digest, "reviewedAt": _iso_now(), "model": model, "issues": issues}
    _set_setting(db, _review_key(project_id, version_id, kind), _dump_json(stored))


def read_semantic_review(
    db: sqlite3.Connection, project_id: str, version_id: str, kind: str, current_digest: str
) -> dict[str, Any]:
    """Read semantic review state against a digest: not_run / stale / issues / passed."""
    try:
        raw = _get_setting(db, _review_key(project_id, version_id, kind))
        if not raw:
            return empty_delivery_review()
        stored = json.loads(raw)
        if not isinstance(stored, dict):
            return empty_delivery_review()
        issues = stored.get("issues") if isinstance(stored.get("issues"), list) else []
        block_count = sum(1 for item in issues if isinstance(item, dict) and item.get("severity") == "block")
        warn_count = len(issues) - block_count
        stale = stored.get("digest") != current_digest
        return {
            "status": "stale" if stale else ("issues" if issues else "passed"),
            "reviewedAt": stored.get("reviewedAt") or "",
            "model": stored.get("model") or "",
            "digest": stored.get("digest") or "",
            "issues": issues,
            "blockCount": block_count,
            "warnCount": warn_count,
        }
    except Exception:
        return empty_delivery_review()
