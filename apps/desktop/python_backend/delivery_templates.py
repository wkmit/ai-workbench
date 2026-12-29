"""Project delivery templates ported from ``apps/desktop/src/main/deliveryTemplates.ts``.

This module is standalone and uses only the Python standard library.  Every
public function that touches storage takes a ``sqlite3.Connection`` whose
``row_factory`` is ``sqlite3.Row`` and whose schema matches the desktop
workspace database (``settings``, ``projects``, ``versions``, ``documents``
and ``prd_documents`` are the tables used here).

Returned objects use the same camelCase field names and shapes as the
TypeScript implementation so they can be serialized directly for the UI.
Validation failures raise ``ValueError`` with the same Chinese messages used
by the TypeScript code.

Writes commit the connection by default (like the other Python domain
modules).  Pass ``commit=False`` when the caller wants to own the transaction.
"""

from __future__ import annotations

import base64
import binascii
import datetime
import html
import io
import json
import math
import os
import re
import sqlite3
import uuid
import zipfile
import xml.etree.ElementTree as ElementTree
from functools import cmp_to_key
from typing import Any, Mapping

try:  # imported as a package module
    from .delivery_default_template import (
        DEFAULT_DELIVERY_TEMPLATE_ID,
        build_default_delivery_template,
    )
except ImportError:  # imported as a top-level module (sidecar layout)
    from delivery_default_template import (
        DEFAULT_DELIVERY_TEMPLATE_ID,
        build_default_delivery_template,
    )

__all__ = [
    "accept_delivery_template_optimization",
    "activate_delivery_template",
    "dismiss_delivery_template_optimization",
    "extract_table_headers_from_markdown",
    "get_active_delivery_template",
    "get_effective_brp_template",
    "import_delivery_template",
    "is_optional_template_heading",
    "is_screenshot_template_section",
    "list_delivery_template_library",
    "list_delivery_templates",
    "normalize_template_heading",
    "parse_html_template_structure",
    "parse_markdown_template_structure",
    "propose_delivery_template_optimization",
    "template_sections_text",
]

Template = dict[str, Any]
TemplateSection = dict[str, Any]

_MAX_TEMPLATE_BYTES = 15 * 1024 * 1024
_TEMPLATE_EXTENSIONS = (".docx", ".md", ".markdown", ".txt")
_MISSING = object()

# JavaScript's \s and String.prototype.trim() whitespace set.  Python's \s
# also contains \x1c-\x1f and \x85 and does not contain \ufeff, so use an
# explicit class where the TS regexes rely on JS whitespace semantics.
_JS_WS_INNER = (
    "\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_JS_WS_CHARS = (
    "\t\n\v\f\r \u00a0\u1680"
    + "".join(chr(code) for code in range(0x2000, 0x200B))
    + "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_JS_WS_RUN_RE = re.compile(f"[{_JS_WS_INNER}]+")
_TAG_RE = re.compile(r"<[^>]+>")
_NUMERIC_ENTITY_RE = re.compile(r"&#(\d+);")

_HEADING_PREFIX_RE = re.compile(
    f"^[{_JS_WS_INNER}]*(?:[0-9]+(?:\\.[0-9]+)*|[一二三四五六七八九十百]+)"
    f"[、.．)）:：{_JS_WS_INNER}]*"
)
_HEADING_CLEAN_RE = re.compile(
    f"[{_JS_WS_INNER}:：、，,。.;；!！?？()（）【】\\[\\]《》<>_\\-—/\\\\|·]"
)
_OPTIONAL_HEADING_RE = re.compile(
    "背景|问题|现状|目标|收益|价值|范围|边界|不做|排除|角色|干系人|场景|权限|流程|"
    "旅程|非功能|性能|可用性|安全|审计|兼容|数据|接口|集成|依赖|风险|发布|上线|"
    "追溯|矩阵|术语|附录|修订|版本记录|目录|截图|原型图|界面预览|原型附录"
)
_SCREENSHOT_HEADING_RE = re.compile(
    f"截图|原型预览|界面预览|原型附录|screen[{_JS_WS_INNER}]*shot|screenshot",
    re.IGNORECASE,
)

_FENCE_RE = re.compile(r"^(`{3,}|~{3,})")
_MARKDOWN_HEADING_RE = re.compile(
    f"^(#{{1,6}})[{_JS_WS_INNER}]+([^\\n\\r\\u2028\\u2029]+?)"
    f"[{_JS_WS_INNER}]*#*[{_JS_WS_INNER}]*$"
)

_MD_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_MD_CODE_RE = re.compile(r"`([^`]+)`")
_MD_BOLD_STAR_RE = re.compile(r"\*\*([^*]+)\*\*")
_MD_BOLD_UNDERSCORE_RE = re.compile(r"__([^_]+)__")
_MD_STRIKE_RE = re.compile(r"~~([^~]+)~~")
_MD_ITALIC_STAR_RE = re.compile(r"\*([^*]+)\*")
_MD_ITALIC_UNDERSCORE_RE = re.compile(r"_([^_]+)_")

_TABLE_SEPARATOR_RE = re.compile(
    f"^[{_JS_WS_INNER}]*\\|?[{_JS_WS_INNER}]*:?-{{2,}}:?[{_JS_WS_INNER}]*"
    f"(?:\\|[{_JS_WS_INNER}]*:?-{{2,}}:?[{_JS_WS_INNER}]*)+\\|?[{_JS_WS_INNER}]*$"
)
_ACRONYM_RE = re.compile(r"\b[A-Z][A-Z0-9_]{2,}(?:-[A-Z0-9]+)*\b", re.ASCII)
_TABLE_TERM_RE = re.compile(
    f"(?:^|\\n)[{_JS_WS_INNER}]{{0,3}}\\|?[{_JS_WS_INNER}]*"
    f"([A-Za-z][A-Za-z0-9+.# /-]{{2,30}})[{_JS_WS_INNER}]*\\|"
)
_EXCLUDED_TERM_RE = re.compile(
    r"^(?:field|name|type|value|null|true|false)$", re.IGNORECASE | re.ASCII
)

_HTML_HEADING_RE = re.compile(r"<h([1-6])[^>]*>([\s\S]*?)</h\1>", re.IGNORECASE)
_HTML_TABLE_RE = re.compile(r"<table[^>]*>([\s\S]*?)</table>", re.IGNORECASE)
_HTML_ROW_RE = re.compile(r"<tr[^>]*>([\s\S]*?)</tr>", re.IGNORECASE)
_HTML_CELL_RE = re.compile(r"<t[hd][^>]*>([\s\S]*?)</t[hd]>", re.IGNORECASE)

_W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_W_HIDDEN_TAGS = {
    _W_NS + "pPr",
    _W_NS + "rPr",
    _W_NS + "tblPr",
    _W_NS + "trPr",
    _W_NS + "tcPr",
    _W_NS + "sdtPr",
    _W_NS + "sectPr",
}


# ---------------------------------------------------------------------------
# Pure text/structure helpers
# ---------------------------------------------------------------------------


def _js_trim(value: str) -> str:
    return value.strip(_JS_WS_CHARS)


def _decode_entities(value: str) -> str:
    value = value.replace("&nbsp;", " ")
    value = value.replace("&amp;", "&")
    value = value.replace("&lt;", "<")
    value = value.replace("&gt;", ">")
    value = value.replace("&quot;", '"')
    value = value.replace("&#39;", "'")
    return _NUMERIC_ENTITY_RE.sub(
        lambda match: chr(int(match.group(1)) & 0xFFFF), value
    )


def _strip_tags(value: str) -> str:
    value = _TAG_RE.sub(" ", value)
    value = _decode_entities(value)
    return _js_trim(_JS_WS_RUN_RE.sub(" ", value))


def normalize_template_heading(value: str) -> str:
    """Normalize a heading the same way ``normalizeTemplateHeading`` does."""
    cleaned = _strip_tags(value)
    cleaned = _HEADING_PREFIX_RE.sub("", cleaned, count=1)
    cleaned = _HEADING_CLEAN_RE.sub("", cleaned)
    return cleaned.lower()


def is_optional_template_heading(title: str) -> bool:
    """Whether a skeleton heading may be omitted for a small change."""
    return bool(_OPTIONAL_HEADING_RE.search(_strip_tags(title)))


def is_screenshot_template_section(title: str) -> bool:
    return bool(_SCREENSHOT_HEADING_RE.search(_strip_tags(title)))


def _strip_markdown_inline(value: str) -> str:
    value = _MD_IMAGE_RE.sub(lambda match: match.group(1), value)
    value = _MD_LINK_RE.sub(lambda match: match.group(1), value)
    value = _MD_CODE_RE.sub(lambda match: match.group(1), value)
    value = _MD_BOLD_STAR_RE.sub(lambda match: match.group(1), value)
    value = _MD_BOLD_UNDERSCORE_RE.sub(lambda match: match.group(1), value)
    value = _MD_STRIKE_RE.sub(lambda match: match.group(1), value)
    value = _MD_ITALIC_STAR_RE.sub(lambda match: match.group(1), value)
    value = _MD_ITALIC_UNDERSCORE_RE.sub(lambda match: match.group(1), value)
    value = value.replace("&amp;", "&")
    value = value.replace("&lt;", "<")
    value = value.replace("&gt;", ">")
    value = value.replace("&quot;", '"')
    return _js_trim(value)


def _extract_markdown_headings(markdown: str, max_level: int = 3) -> list[dict[str, Any]]:
    """Port of ``extractMarkdownHeadings`` (the id is not needed downstream)."""
    headings: list[dict[str, Any]] = []
    fence: str | None = None
    for line in markdown.replace("\r\n", "\n").split("\n"):
        trimmed = _js_trim(line)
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
        match = _MARKDOWN_HEADING_RE.match(line)
        if not match:
            continue
        level = len(match.group(1))
        if level > max_level:
            continue
        text = _strip_markdown_inline(match.group(2))
        if not text:
            continue
        headings.append({"text": text, "level": level})
    return headings


def _pick_primary_sections(headings: list[dict[str, Any]]) -> list[TemplateSection]:
    if not headings:
        return []
    usable = [
        heading for heading in headings if 1 <= int(heading["level"]) <= 3
    ]
    if not usable:
        return []
    level_two = [heading for heading in usable if int(heading["level"]) == 2]
    level_one = [heading for heading in usable if int(heading["level"]) == 1]
    if len(level_two) >= 2:
        primary = level_two
    elif len(level_one) >= 2:
        primary = level_one
    else:
        min_level = min(int(heading["level"]) for heading in usable)
        primary = [heading for heading in usable if int(heading["level"]) == min_level]
    if len(primary) < 2:
        # Documents with a single H1 title and H2 sections use the H2 headings.
        if level_two:
            primary = level_two
        elif len(level_one) == 1:
            primary = usable[1:]
    seen: set[str] = set()
    result: list[TemplateSection] = []
    for heading in primary:
        title = _js_trim(
            re.sub(r"^#+[" + _JS_WS_INNER + r"]*", "", _strip_tags(heading["title"]))
        )
        normalized = normalize_template_heading(title)
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        result.append(
            {
                "title": title,
                "normalized": normalized,
                "level": int(heading["level"]),
                "required": not is_optional_template_heading(title),
            }
        )
    return result


def extract_table_headers_from_markdown(text: str) -> list[list[str]]:
    lines = text.replace("\r\n", "\n").split("\n")
    headers: list[list[str]] = []
    for index in range(len(lines) - 1):
        line = _js_trim(lines[index])
        next_line = _js_trim(lines[index + 1])
        if "|" not in line or not _TABLE_SEPARATOR_RE.match(next_line):
            continue
        stripped = re.sub(r"^\|", "", line, count=1)
        stripped = re.sub(r"\|$", "", stripped, count=1)
        cells = [
            _js_trim(_strip_tags(cell))
            for cell in stripped.split("|")
        ]
        cells = [cell for cell in cells if cell]
        if len(cells) > 1:
            headers.append(cells)
    return headers[:24]


def _extract_terminology(text: str) -> list[str]:
    terms: dict[str, None] = {}
    for match in _ACRONYM_RE.finditer(text):
        terms[match.group(0)] = None
    for match in _TABLE_TERM_RE.finditer(text):
        term = _js_trim(match.group(1))
        if term and not _EXCLUDED_TERM_RE.match(term):
            terms[term] = None
    return list(terms)[:24]


def parse_markdown_template_structure(markdown: str) -> dict[str, Any]:
    headings = _extract_markdown_headings(markdown, max_level=3)
    return {
        "sections": _pick_primary_sections(
            [{"title": heading["text"], "level": heading["level"]} for heading in headings]
        ),
        "tableHeaders": extract_table_headers_from_markdown(markdown),
        "terminology": _extract_terminology(markdown),
    }


def parse_html_template_structure(html_text: str) -> dict[str, Any]:
    headings: list[dict[str, Any]] = []
    for match in _HTML_HEADING_RE.finditer(html_text):
        headings.append(
            {"title": _strip_tags(match.group(2)), "level": int(match.group(1))}
        )
    table_headers: list[list[str]] = []
    for table_match in _HTML_TABLE_RE.finditer(html_text):
        first_row = _HTML_ROW_RE.search(table_match.group(1))
        if not first_row:
            continue
        cells = [
            _strip_tags(cell_match.group(1))
            for cell_match in _HTML_CELL_RE.finditer(first_row.group(1))
        ]
        if len(cells) > 1:
            table_headers.append(cells)
    return {
        "sections": _pick_primary_sections(headings),
        "tableHeaders": table_headers[:24],
        "terminology": _extract_terminology(_TAG_RE.sub(" ", html_text)),
    }


def _docx_heading_level(paragraph: Any, style_names: Mapping[str, str]) -> int:
    """Mimic mammoth's default paragraph-style to heading mapping."""
    properties = paragraph.find(_W_NS + "pPr")
    if properties is None:
        return 0
    style = properties.find(_W_NS + "pStyle")
    if style is None:
        return 0
    style_id = style.get(_W_NS + "val") or ""
    direct = re.fullmatch(r"Heading([1-6])", style_id)
    if direct:
        return int(direct.group(1))
    if style_id == "Heading":
        return 1
    name = (style_names.get(style_id) or "").strip()
    named = re.fullmatch(r"[Hh]eading ([1-6])", name) or re.fullmatch(
        r"heading ([1-6])", name
    )
    if named:
        return int(named.group(1))
    if name == "Heading" or name == "heading":
        return 1
    return 0


def _docx_inline_text(element: Any) -> list[str]:
    """Collect visible run text while ignoring paragraph/run property blocks."""
    pieces: list[str] = []
    for child in element:
        tag = child.tag
        if tag in _W_HIDDEN_TAGS:
            continue
        if tag == _W_NS + "t":
            pieces.append(child.text or "")
        elif tag == _W_NS + "tab":
            pieces.append("\t")
        elif tag in (_W_NS + "br", _W_NS + "cr"):
            pieces.append("\n")
        elif tag == _W_NS + "noBreakHyphen":
            pieces.append("-")
        else:
            pieces.extend(_docx_inline_text(child))
    return pieces


def _docx_cell_text(cell: Any) -> str:
    paragraphs = [
        "".join(_docx_inline_text(paragraph))
        for paragraph in cell.iter(_W_NS + "p")
    ]
    return " ".join(part for part in paragraphs if part)


def _docx_blocks(container: Any, style_names: Mapping[str, str]) -> list[str]:
    blocks: list[str] = []
    for child in container:
        tag = child.tag
        if tag == _W_NS + "p":
            text = "".join(_docx_inline_text(child))
            level = _docx_heading_level(child, style_names)
            escaped = html.escape(text, quote=False)
            if level and text.strip():
                blocks.append(f"<h{level}>{escaped}</h{level}>")
            elif text:
                blocks.append(f"<p>{escaped}</p>")
        elif tag == _W_NS + "tbl":
            rows: list[str] = []
            for row in child.findall(_W_NS + "tr"):
                cells = [
                    html.escape(_docx_cell_text(cell), quote=False)
                    for cell in row.findall(_W_NS + "tc")
                ]
                if cells:
                    rows.append("<tr>" + "".join(f"<td>{cell}</td>" for cell in cells) + "</tr>")
            if rows:
                blocks.append("<table>" + "".join(rows) + "</table>")
        elif tag in (_W_NS + "sdt", _W_NS + "sdtContent", _W_NS + "customXml"):
            blocks.extend(_docx_blocks(child, style_names))
    return blocks


def _docx_to_html(buffer: bytes) -> str:
    """Best-effort standard-library equivalent of mammoth.convertToHtml.

    Only the document structure matters to the template library, so paragraphs
    with Word's built-in heading styles become ``<h1>``-``<h6>`` and tables
    become simple HTML tables.  No third-party dependency is required.
    """
    with zipfile.ZipFile(io.BytesIO(buffer)) as archive:
        document_xml = archive.read("word/document.xml")
        style_names: dict[str, str] = {}
        try:
            styles_xml = archive.read("word/styles.xml")
        except KeyError:
            styles_xml = None
        if styles_xml:
            styles_root = ElementTree.fromstring(styles_xml)
            for style in styles_root.iter(_W_NS + "style"):
                style_id = style.get(_W_NS + "styleId")
                name_element = style.find(_W_NS + "name")
                if style_id and name_element is not None:
                    style_names[style_id] = name_element.get(_W_NS + "val") or ""
    root = ElementTree.fromstring(document_xml)
    body = root.find(_W_NS + "body")
    if body is None:
        return ""
    return "".join(_docx_blocks(body, style_names))


# ---------------------------------------------------------------------------
# Settings-backed template library
# ---------------------------------------------------------------------------


def _library_key(project_id: str) -> str:
    return f"delivery_templates:{project_id}"


def _get_setting(db: sqlite3.Connection, key: str) -> str | None:
    row = db.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row is not None else None


def _set_setting(db: sqlite3.Connection, key: str, value: str) -> None:
    db.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )


def _reject_json_constant(value: str) -> Any:
    raise ValueError(f"Invalid JSON constant: {value}")


def _save_templates(db: sqlite3.Connection, project_id: str, templates: list[Template]) -> None:
    _set_setting(
        db,
        _library_key(project_id),
        json.dumps(templates, ensure_ascii=False, separators=(",", ":")),
    )


def list_delivery_templates(db: sqlite3.Connection, project_id: str) -> list[Template]:
    """Read a project's templates, filling in legacy ``required`` flags.

    When the project has no active PRD template yet, the single system-created
    template is returned as active (and inherited by BRP), so generation and
    structure checks follow the initialized format.  A user-uploaded template
    can be activated to replace it; the built-in template is then archived and
    remains selectable as a previous version.
    """
    try:
        raw = _get_setting(db, _library_key(project_id))
        parsed: Any = (
            json.loads(raw, parse_constant=_reject_json_constant) if raw else []
        )
        if not isinstance(parsed, list):
            parsed = []
        templates: list[Template] = []
        if isinstance(parsed, list):
            for template in parsed:
                if not isinstance(template, dict):
                    raise TypeError("delivery template must be an object")
                raw_sections = template.get("sections") or []
                if not isinstance(raw_sections, list):
                    raise TypeError("delivery template sections must be an array")
                sections: list[TemplateSection] = []
                for section in raw_sections:
                    if not isinstance(section, dict):
                        raise TypeError("delivery template section must be an object")
                    item = dict(section)
                    if "required" not in section:
                        item["required"] = not is_optional_template_heading(section.get("title"))
                    sections.append(item)
                item = dict(template)
                item["sections"] = sections
                templates.append(item)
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


def _to_js_number(value: Any) -> float:
    if value is _MISSING:
        return math.nan
    if value is None:
        return 0.0
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        cleaned = value.strip()
        if not cleaned:
            return 0.0
        try:
            return float(cleaned)
        except ValueError:
            return math.nan
    return math.nan


def _locale_compare_strings(left: str, right: str) -> int:
    # updatedAt values are ISO-8601 UTC strings, so locale collation and code
    # point ordering agree for the data this app writes.
    if left == right:
        return 0
    return -1 if left < right else 1


def _order_templates(templates: list[Template]) -> list[Template]:
    def compare(left: Template, right: Template) -> int:
        def weight(item: Template) -> int:
            status = item.get("status")
            if status == "active":
                return 0
            if status == "candidate":
                return 1
            return 2

        diff = weight(left) - weight(right)
        if diff:
            return diff
        left_version = _to_js_number(left.get("version", _MISSING))
        right_version = _to_js_number(right.get("version", _MISSING))
        if (
            not math.isnan(left_version)
            and not math.isnan(right_version)
            and left_version != right_version
        ):
            # TS: b.version - a.version (higher version first).
            return 1 if right_version > left_version else -1
        left_updated = left.get("updatedAt")
        right_updated = right.get("updatedAt")
        if not isinstance(left_updated, str) or not isinstance(right_updated, str):
            raise TypeError("template updatedAt must be a string")
        return _locale_compare_strings(right_updated, left_updated)

    return sorted(templates, key=cmp_to_key(compare))


def list_delivery_template_library(
    db: sqlite3.Connection, project_id: str
) -> dict[str, list[Template]]:
    all_templates = list_delivery_templates(db, project_id)
    return {
        "brp": _order_templates(
            [item for item in all_templates if item.get("kind") == "brp"]
        ),
        "prd": _order_templates(
            [item for item in all_templates if item.get("kind") == "prd"]
        ),
    }


def get_active_delivery_template(
    db: sqlite3.Connection, project_id: str, kind: str
) -> Template | None:
    for template in list_delivery_templates(db, project_id):
        if template.get("kind") == kind and template.get("status") == "active":
            return template
    return None


def get_effective_brp_template(
    db: sqlite3.Connection, project_id: str
) -> Template | None:
    """Reuse the active PRD template for BRP, excluding screenshot sections."""
    direct = get_active_delivery_template(db, project_id, "brp")
    base = direct or get_active_delivery_template(db, project_id, "prd")
    if not base:
        return None
    sections = [
        section
        for section in base.get("sections") or []
        if not is_screenshot_template_section(section["title"])
    ]
    if not sections:
        return None
    if direct and len(sections) == len(direct.get("sections") or []):
        return direct
    result = dict(base)
    result.update(
        {
            "id": direct["id"] if direct else f"{base['id']}:as-brp",
            "kind": "brp",
            "name": direct["name"] if direct else f"沿用 PRD 格式 · {base['name']}",
            "sections": sections,
        }
    )
    return result


# ---------------------------------------------------------------------------
# Import
# ---------------------------------------------------------------------------


def _iso_now() -> str:
    return (
        datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _decode_base64_lenient(value: Any) -> bytes:
    """Approximate Buffer.from(value, 'base64') leniency."""
    if not value:
        return b""
    text = value if isinstance(value, str) else str(value)
    # Node ignores characters outside the base64 alphabet, accepts URL-safe
    # '-'/'_' and tolerates missing padding.
    text = re.sub(r"[^A-Za-z0-9+/=_-]", "", text)
    text = text.replace("-", "+").replace("_", "/").replace("=", "")
    if len(text) % 4 == 1:
        text = text[:-1]
    text += "=" * ((4 - len(text) % 4) % 4)
    try:
        return base64.b64decode(text, validate=False)
    except (binascii.Error, ValueError):
        return b""


def _template_extension(file_name: str) -> str:
    # Node's path.basename ignores trailing separators; strip them for parity.
    normalized = file_name
    while len(normalized) > 1 and normalized[-1] in ("/", "\\"):
        normalized = normalized[:-1]
    base_name = os.path.basename(normalized)
    if base_name in (".", ".."):
        return ""
    return os.path.splitext(base_name)[1].lower()


def _project_exists(db: sqlite3.Connection, project_id: str) -> bool:
    row = db.execute(
        "SELECT 1 FROM projects WHERE id = ? LIMIT 1", (project_id,)
    ).fetchone()
    return row is not None


def import_delivery_template(
    db: sqlite3.Connection,
    workspace_path: str | os.PathLike[str],
    project_id: str,
    input: Mapping[str, Any],
    *,
    commit: bool = True,
) -> Template:
    """Import a .docx/.md/.markdown/.txt template as a candidate version."""
    kind = input.get("kind")
    if kind not in ("brp", "prd"):
        raise ValueError("仅支持导入 BRP 或 PRD 模板")
    if not _project_exists(db, project_id):
        raise ValueError("项目不存在")
    workspace = os.fspath(workspace_path)

    raw_file_name = input.get("fileName") or "template.md"
    file_name = os.path.basename(raw_file_name)
    extension = _template_extension(file_name)
    if extension not in _TEMPLATE_EXTENSIONS:
        raise ValueError("仅支持 .docx、.md / .markdown 格式的模板文档")
    buffer = _decode_base64_lenient(input.get("base64"))
    if not buffer:
        raise ValueError("模板文档为空")
    if len(buffer) > _MAX_TEMPLATE_BYTES:
        raise ValueError("模板文档过大（上限 15 MB）")
    source_format = "docx" if extension == ".docx" else "md"
    if source_format == "docx":
        try:
            structure = parse_html_template_structure(_docx_to_html(buffer))
        except Exception as error:
            raise ValueError(f"无法解析 Word 模板文档：{error}") from error
    else:
        structure = parse_markdown_template_structure(buffer.decode("utf-8", errors="replace"))
    if len(structure["sections"]) < 2:
        raise ValueError(
            "未识别到至少两个章节标题。请使用带标题样式（标题 1 / 标题 2）的 Word 文档，"
            "或使用 # / ## Markdown 标题。"
        )

    template_id = f"doctpl_{uuid.uuid4()}"
    now = _iso_now()
    template_dir = os.path.join(workspace, ".workbench", "delivery-templates")
    os.makedirs(template_dir, exist_ok=True)
    style_file_name = f"{template_id}{'.docx' if extension == '.docx' else '.md'}"
    style_path = os.path.join(template_dir, style_file_name)
    with open(style_path, "wb") as handle:
        handle.write(buffer)
    base_name = _js_trim(re.sub(r"\.[^.]+$", "", file_name))
    template: Template = {
        "id": template_id,
        "projectId": project_id,
        "kind": kind,
        "name": base_name or f"{str(kind).upper()} 模板",
        "version": 1,
        "status": "candidate",
        "sourceFileName": file_name,
        "sourceFormat": source_format,
        "sections": structure["sections"],
        "tableHeaders": structure["tableHeaders"],
        "terminology": structure["terminology"],
        "styleRefPath": os.path.relpath(style_path, workspace).replace("\\", "/"),
        "createdAt": now,
        "updatedAt": now,
        "optimization": None,
    }
    all_templates = list_delivery_templates(db, project_id)
    all_templates.append(template)
    _save_templates(db, project_id, all_templates)
    if commit:
        db.commit()
    return template


# ---------------------------------------------------------------------------
# Activation and artifact-driven optimization
# ---------------------------------------------------------------------------


def activate_delivery_template(
    db: sqlite3.Connection,
    project_id: str,
    template_id: str,
    *,
    commit: bool = True,
) -> Template:
    all_templates = list_delivery_templates(db, project_id)
    target = next((item for item in all_templates if item.get("id") == template_id), None)
    if target is None:
        raise ValueError("模板不存在")
    if target.get("status") == "archived" and target.get("optimization") is not None:
        target["optimization"] = None
    for template in all_templates:
        if (
            template.get("kind") == target.get("kind")
            and template.get("id") != target.get("id")
            and template.get("status") == "active"
        ):
            template["status"] = "archived"
    target["status"] = "active"
    target["updatedAt"] = _iso_now()
    _save_templates(db, project_id, all_templates)
    if commit:
        db.commit()
    return target


def _natural_compare(left: str, right: str) -> int:
    """Natural-order comparison approximating localeCompare(..., numeric)."""
    if left == right:
        return 0
    left_index = 0
    right_index = 0
    while left_index < len(left) and right_index < len(right):
        left_char = left[left_index]
        right_char = right[right_index]
        if left_char.isascii() and left_char.isdigit() and right_char.isascii() and right_char.isdigit():
            left_end = left_index
            while (
                left_end < len(left)
                and left[left_end].isascii()
                and left[left_end].isdigit()
            ):
                left_end += 1
            right_end = right_index
            while (
                right_end < len(right)
                and right[right_end].isascii()
                and right[right_end].isdigit()
            ):
                right_end += 1
            left_number = int(left[left_index:left_end])
            right_number = int(right[right_index:right_end])
            if left_number != right_number:
                return -1 if left_number < right_number else 1
            left_index = left_end
            right_index = right_end
            continue
        left_folded = left_char.casefold()
        right_folded = right_char.casefold()
        if left_folded != right_folded:
            return -1 if left_folded < right_folded else 1
        left_index += 1
        right_index += 1
    if left_index < len(left):
        return 1
    if right_index < len(right):
        return -1
    return 0


def _list_versions(db: sqlite3.Connection, project_id: str) -> list[dict[str, Any]]:
    project_row = db.execute(
        "SELECT current_version_id FROM projects WHERE id = ?", (project_id,)
    ).fetchone()
    current_id = project_row["current_version_id"] if project_row is not None else None
    rows = db.execute(
        "SELECT id, label FROM versions WHERE project_id = ?", (project_id,)
    ).fetchall()
    versions = [
        {
            "id": row["id"],
            "label": row["label"],
            "isCurrent": row["id"] == current_id,
        }
        for row in rows
    ]

    def compare(left: dict[str, Any], right: dict[str, Any]) -> int:
        if left["isCurrent"]:
            return 0 if right["isCurrent"] else -1
        if right["isCurrent"]:
            return 1
        return -_natural_compare(left["label"], right["label"])

    return sorted(versions, key=cmp_to_key(compare))


def _get_current_project(db: sqlite3.Connection) -> dict[str, Any]:
    current_id = _get_setting(db, "current_project_id")
    row = None
    if current_id:
        row = db.execute(
            "SELECT id, current_version_id FROM projects WHERE id = ?", (current_id,)
        ).fetchone()
    if row is None:
        row = db.execute(
            "SELECT id, current_version_id FROM projects ORDER BY created_at ASC, rowid ASC LIMIT 1"
        ).fetchone()
    if row is None:
        raise ValueError("工作空间还没有项目")
    return {"id": row["id"], "currentVersionId": row["current_version_id"]}


def _get_brp(db: sqlite3.Connection, project_id: str, version_id: str) -> dict[str, Any] | None:
    if not version_id:
        return None
    row = db.execute(
        "SELECT content FROM documents WHERE project_id = ? AND type = 'BRP' AND version_id = ? "
        "ORDER BY rowid ASC LIMIT 1",
        (project_id, version_id),
    ).fetchone()
    return {"content": row["content"]} if row is not None else None


def _prd_section_title(section: Any, index: int) -> str:
    fallback = f"章节 {index + 1}"
    if isinstance(section, str):
        return fallback
    if section is None:
        raise TypeError("PRD section cannot be null")
    if isinstance(section, Mapping):
        title = section.get("title")
    elif isinstance(section, (int, float, bool)):
        title = None
    else:
        title = getattr(section, "title", None)
    return title or fallback


def _get_prd_sections(
    db: sqlite3.Connection, project_id: str, version_id: str
) -> list[Any] | None:
    row = db.execute(
        "SELECT sections_json FROM prd_documents WHERE project_id = ? AND version_id = ?",
        (project_id, version_id),
    ).fetchone()
    if row is None:
        return None
    raw = row["sections_json"]
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return []
    return parsed if isinstance(parsed, list) else []


def _sections_from_artifact(
    db: sqlite3.Connection, project_id: str, kind: str
) -> dict[str, Any] | None:
    project = _get_current_project(db)
    versions = _list_versions(db, project_id)
    current_id = project.get("currentVersionId") or next(
        (version["id"] for version in versions if version["isCurrent"]), None
    )
    if not current_id and versions:
        current_id = versions[0]["id"]
    version = next((item for item in versions if item["id"] == current_id), None)
    if version is None and versions:
        version = versions[0]
    if version is None:
        return None
    version_id = version["id"]
    version_label = version["label"]
    if kind == "brp":
        brp = _get_brp(db, project_id, version_id)
        if brp is None:
            return None
        structure = parse_markdown_template_structure(brp["content"])
        return {"sections": structure["sections"], "versionLabel": version_label}
    raw_sections = _get_prd_sections(db, project_id, version_id)
    if raw_sections is None:
        return None
    seen: set[str] = set()
    sections: list[TemplateSection] = []
    for index, raw_section in enumerate(raw_sections):
        title = _prd_section_title(raw_section, index)
        normalized = normalize_template_heading(title)
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        sections.append(
            {
                "title": title,
                "normalized": normalized,
                "level": 2,
                "required": not is_optional_template_heading(title),
            }
        )
    return {"sections": sections, "versionLabel": version_label}


def propose_delivery_template_optimization(
    db: sqlite3.Connection,
    project_id: str,
    template_id: str,
    *,
    commit: bool = True,
) -> Template:
    all_templates = list_delivery_templates(db, project_id)
    target = next((item for item in all_templates if item.get("id") == template_id), None)
    if target is None:
        raise ValueError("模板不存在")
    if target.get("status") != "active":
        raise ValueError("只能对当前启用的项目模板提出优化建议")
    kind = target.get("kind")
    latest = _sections_from_artifact(db, project_id, kind)
    if latest is None:
        raise ValueError(
            f"当前项目还没有{str(kind).upper()}产物，暂时没有可供学习的修改样本"
        )
    existing = {section.get("normalized") for section in target.get("sections") or []}
    extras = [
        section for section in latest["sections"] if section.get("normalized") not in existing
    ]
    now = _iso_now()
    optimization: dict[str, Any] | None = None
    if extras:
        kind_label = str(kind).upper()
        version_label = latest["versionLabel"]
        optimization = {
            "id": f"opt_{uuid.uuid4()}",
            "summary": (
                f"从当前版本 {version_label} 的 {kind_label} 中学习到 {len(extras)} 个模板尚未包含的章节，"
                "建议加入模板。"
            ),
            "basis": (
                f"来源：当前版本 {version_label} 的{kind_label}实际保存内容；"
                "仅学习章节结构，不复制业务内容。"
            ),
            "proposedSections": [
                *(dict(section) for section in target.get("sections") or []),
                *({**section, "level": 2} for section in extras),
            ],
            "addedSections": [section["title"] for section in extras],
            "createdAt": now,
        }
    target["optimization"] = optimization
    target["updatedAt"] = now
    _save_templates(db, project_id, all_templates)
    if commit:
        db.commit()
    return target


def accept_delivery_template_optimization(
    db: sqlite3.Connection,
    project_id: str,
    template_id: str,
    *,
    commit: bool = True,
) -> Template:
    all_templates = list_delivery_templates(db, project_id)
    target = next((item for item in all_templates if item.get("id") == template_id), None)
    if target is None:
        raise ValueError("模板不存在")
    optimization = target.get("optimization")
    if not optimization or not optimization.get("addedSections"):
        raise ValueError("没有待确认的模板优化建议")
    now = _iso_now()
    for template in all_templates:
        if (
            template.get("kind") == target.get("kind")
            and template.get("id") != target.get("id")
            and template.get("status") == "active"
        ):
            template["status"] = "archived"
    target["status"] = "archived"
    target["optimization"] = None
    target["updatedAt"] = now
    next_template = dict(target)
    next_template.update(
        {
            "id": f"doctpl_{uuid.uuid4()}",
            "version": int(target.get("version") or 0) + 1,
            "status": "active",
            "sections": optimization["proposedSections"],
            "createdAt": now,
            "updatedAt": now,
            "optimization": None,
        }
    )
    all_templates.append(next_template)
    _save_templates(db, project_id, all_templates)
    if commit:
        db.commit()
    return next_template


def dismiss_delivery_template_optimization(
    db: sqlite3.Connection,
    project_id: str,
    template_id: str,
    *,
    commit: bool = True,
) -> Template:
    all_templates = list_delivery_templates(db, project_id)
    target = next((item for item in all_templates if item.get("id") == template_id), None)
    if target is None:
        raise ValueError("模板不存在")
    target["optimization"] = None
    target["updatedAt"] = _iso_now()
    _save_templates(db, project_id, all_templates)
    if commit:
        db.commit()
    return target


def template_sections_text(template: Mapping[str, Any]) -> str:
    return "\n".join(
        f"{index + 1}. {section['title']}"
        for index, section in enumerate(template.get("sections") or [])
    )
