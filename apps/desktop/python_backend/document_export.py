"""Deterministic content layer of ``apps/desktop/src/main/documentExport.ts``.

This module ports the *content* parts of the Electron main-process exporter:

* ``ExportDocumentContent`` / ``ExportImage`` value objects
* ``build_export_content`` (canonical Markdown for BRP / PRD, confirmation
  evidence, optional PRD screenshot appendix)
* ``markdown_for_document``
* ``render_export_html`` (printable HTML with cover, TOC, heading anchors and
  the screenshot appendix)

Binary DOCX / PDF generation is intentionally *not* ported; that is a renderer
boundary (``docx`` / Chromium ``printToPDF`` in TypeScript).

Parity notes
------------
* Markdown, whitespace, labels and the HTML document shell are byte-for-byte
  ports of the TypeScript implementation.  ``render_export_html`` re-implements
  the small, dependency-free subset of ``marked`` v18.4.2 (``gfm: true``,
  ``breaks: true``) that the exporter uses, including GFM tables, task lists,
  strikethrough, fenced code, heading/anchor extraction and entity escaping.
  It reproduces ``marked.parse`` output for the constructs produced by the
  workbench drafts (and common user-authored Markdown).  Exotic CommonMark /
  HTML blocks may still differ in obscure edge cases; the TypeScript renderer
  remains the reference if a future marked upgrade changes them.
* ``formatExportTime`` / ``formatEvidenceTime`` are local-time
  ``Intl.DateTimeFormat('zh-CN', ...)`` outputs: ``YYYY/MM/DD HH:MM[:SS]`` in
  the host time zone.  Evidence timestamps are expected to be ISO strings, as
  written by the desktop app.
* The database is read with ``sqlite3.Connection(row_factory=sqlite3.Row)``
  and uses the same tables as ``WorkspaceDatabase``.  Confirmation evidence is
  delegated to :func:`delivery_spec.get_delivery_confirmation_evidence`, so a
  stale or missing confirmation adds no evidence lines, exactly like TS.
* Screenshots: callers may pass an explicit list of
  ``{title, kind, data}`` mappings (``data`` may be ``bytes`` or base64 text),
  or :class:`ExportImage` objects.  Passing ``screenshots=None`` (the default)
  means "unspecified": for PRD exports it loads the stored PRD screenshots
  from ``screenshots_json`` via ``filePath`` when ``workspace_path`` is given
  (mirroring ``readPrdExportImages`` in ``ipc.ts``: containment-checked and
  missing files skipped); otherwise it means no screenshots.  An explicit
  ``[]`` always means no screenshots (this is the TS default).

No TypeScript / Node dependency is required at runtime.
"""

from __future__ import annotations

import base64
import binascii
import os
import re
import sqlite3
import unicodedata
import urllib.parse
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

try:  # package import (python_backend.document_export)
    from . import delivery_spec
except ImportError:  # top-level import when cwd is python_backend
    import delivery_spec

__all__ = [
    "ExportImage",
    "ExportDocumentContent",
    "build_export_content",
    "markdown_for_document",
    "render_export_html",
    "format_export_time",
    "format_evidence_time",
    "load_prd_screenshot_images",
    "normalize_screenshots",
]


# ---------------------------------------------------------------------------
# Small JS-compatible string / escape helpers
# ---------------------------------------------------------------------------

# ECMAScript WhiteSpace + LineTerminator (what String.prototype.trim removes).
_JS_WS = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_JS_WS_SET = frozenset(_JS_WS)

_ASCII_PUNCT = frozenset("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")


def _js_trim(value: Any) -> str:
    return str("" if value is None else value).strip(_JS_WS)


def _js_isspace(ch: str) -> bool:
    return ch == "" or ch in _JS_WS_SET


def _escape_replacements(ch: str) -> str:
    return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    }.get(ch, ch)


_NO_ENCODE_RE = re.compile(
    r"[<>\"']|&(?!(?:#\d{1,7}|#[Xx][A-Fa-f0-9]{1,6}|[A-Za-z0-9_]+);)"
)


def escape_html_entities(value: str, encode: bool = False) -> str:
    """Port of marked's ``escapeHtmlEntities``.

    ``encode=True`` escapes every ``&``; otherwise existing entities survive.
    """
    if value is None:
        return ""
    if encode:
        return "".join(
            _escape_replacements(ch) if ch in "&<>\"'" else ch for ch in value
        )
    return _NO_ENCODE_RE.sub(lambda m: _escape_replacements(m.group(0)), value)


def _clean_url(href: str) -> str | None:
    """Port of marked's ``cleanUrl`` (JS ``encodeURI`` + ``%25`` -> ``%``)."""
    try:
        return urllib.parse.quote(
            href, safe=";,/?:@&=+$-_.!~*'()#%"
        )
    except (UnicodeEncodeError, ValueError):
        return None


_NUMERIC_REF_RE = re.compile(r"&#(?:(\d{1,7})|[Xx]([A-Fa-f0-9]{1,6}));")
_NUMERIC_REF_OR_AMP_RE = re.compile(
    r"&#(?:(\d{1,7})|[Xx]([A-Fa-f0-9]{1,6}));"
    r"|&(?!(?:#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|[A-Za-z0-9_]+);)"
)


def decode_numeric_character_references(text: str) -> str:
    """Numeric character references stand for their character outside code."""
    if not _NUMERIC_REF_RE.search(text):
        return text

    def replace(match: re.Match[str]) -> str:
        dec, hex_value = match.group(1), match.group(2)
        if dec is None and hex_value is None:
            return "&amp;"
        code = int(dec, 10) if dec is not None else int(hex_value, 16)
        if code == 0 or code > 0x10FFFF or 0xD800 <= code <= 0xDFFF:
            return "\ufffd"
        return "&amp;" if code == 38 else chr(code)

    return _NUMERIC_REF_OR_AMP_RE.sub(replace, text)


def _unescape_markdown_punctuation(value: str) -> str:
    return re.sub(r"\\([!\"#$%&'()*+,\-./:;<=>?@\[\\\]^_`{|}~])", r"\1", value)


def _is_unicode_punct(ch: str, gfm: bool = False) -> bool:
    if not ch:
        return False
    if gfm and ch == "~":
        return False
    return unicodedata.category(ch)[0] in ("P", "S")


def _is_punct_or_space(ch: str, gfm: bool = False) -> bool:
    return ch == "" or _js_isspace(ch) or _is_unicode_punct(ch, gfm)


def _is_not_punct_or_space(ch: str, gfm: bool = False) -> bool:
    return ch != "" and not _is_punct_or_space(ch, gfm)


def _xml_escape(value: str) -> str:
    return (
        str(value)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&#39;")
    )


# ---------------------------------------------------------------------------
# Date formatting (Intl.DateTimeFormat('zh-CN', ...), local time)
# ---------------------------------------------------------------------------

_DATE_ONLY_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_SLASH_DATE_RE = re.compile(
    r"^(\d{4})/(\d{1,2})/(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$"
)


def _parse_date_value(value: Any) -> datetime | None:
    """Parse JS ``new Date(value)``-style ISO / date-time input into local time."""
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, date):
        dt = datetime(value.year, value.month, value.day)
    elif isinstance(value, (int, float)):
        try:
            return datetime.fromtimestamp(float(value)).astimezone()
        except (OverflowError, OSError, ValueError):
            return None
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        match = _DATE_ONLY_RE.match(text)
        if match:
            try:
                return datetime(
                    int(match.group(1)), int(match.group(2)), int(match.group(3)),
                    tzinfo=timezone.utc,
                ).astimezone()
            except ValueError:
                return None
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            slash = _SLASH_DATE_RE.match(text)
            if not slash:
                return None
            try:
                fraction = slash.group(7) or ""
                microsecond = int((fraction + "000000")[:6]) if fraction else 0
                dt = datetime(
                    int(slash.group(1)), int(slash.group(2)), int(slash.group(3)),
                    int(slash.group(4) or 0), int(slash.group(5) or 0),
                    int(slash.group(6) or 0), microsecond,
                )
            except ValueError:
                return None
    else:
        return None
    try:
        if dt.tzinfo is None:
            # A wall-clock string without an offset is local time, like JS Date.
            return dt.astimezone()
        return dt.astimezone()
    except (OverflowError, OSError, ValueError):
        return None


def _coerce_now(now: Any) -> datetime:
    if now is None:
        return datetime.now().astimezone()
    dt = _parse_date_value(now)
    if dt is None:
        raise ValueError(f"无法解析导出时间: {now!r}")
    return dt


def format_export_time(now: Any = None) -> str:
    """``formatExportTime``: ``YYYY/MM/DD HH:MM`` in the host's time zone."""
    dt = _coerce_now(now)
    return f"{dt.year:04d}/{dt.month:02d}/{dt.day:02d} {dt.hour:02d}:{dt.minute:02d}"


def format_evidence_time(value: Any) -> str:
    """``formatEvidenceTime``: invalid / missing values degrade safely."""
    text = "" if value is None else str(value)
    if not text:
        return "—"
    dt = _parse_date_value(text)
    if dt is None:
        return text
    return (
        f"{dt.year:04d}/{dt.month:02d}/{dt.day:02d} "
        f"{dt.hour:02d}:{dt.minute:02d}:{dt.second:02d}"
    )


# ---------------------------------------------------------------------------
# Value objects
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ExportImage:
    """Normalised screenshot metadata (mirrors the TS ``ExportImage``)."""

    title: str
    data: bytes
    kind: str  # 'jpg' | 'png'

    @property
    def dataBase64(self) -> str:
        return base64.b64encode(self.data).decode("ascii")

    def to_dict(self) -> dict[str, Any]:
        return {"title": self.title, "kind": self.kind, "data": self.dataBase64}

    def __getitem__(self, key: str) -> Any:
        if key in ("title", "kind"):
            return getattr(self, key)
        if key in ("data", "base64", "dataBase64"):
            return self.dataBase64 if key != "data" else self.data
        raise KeyError(key)


@dataclass
class ExportDocumentContent:
    """Mirrors the TS ``ExportDocumentContent`` interface (camelCase fields)."""

    kind: str
    title: str
    projectName: str
    unitName: str
    versionLabel: str
    documentVersion: str
    status: str
    generatedAt: str
    markdown: str
    screenshots: list[ExportImage] = field(default_factory=list)
    screenshotsMarkdown: str = ""

    def __getitem__(self, key: str) -> Any:
        return getattr(self, key)

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)

    def to_dict(self) -> dict[str, Any]:
        """JSON-friendly representation (screenshot bytes become base64)."""
        return {
            "kind": self.kind,
            "title": self.title,
            "projectName": self.projectName,
            "unitName": self.unitName,
            "versionLabel": self.versionLabel,
            "documentVersion": self.documentVersion,
            "status": self.status,
            "generatedAt": self.generatedAt,
            "markdown": self.markdown,
            "screenshots": [image.to_dict() for image in self.screenshots],
            "screenshotsMarkdown": self.screenshotsMarkdown,
        }


# ---------------------------------------------------------------------------
# Screenshot normalisation / DB loading
# ---------------------------------------------------------------------------


def _decode_base64_data(value: str) -> bytes:
    text = value.strip()
    if text.startswith("data:") and "," in text:
        text = text.split(",", 1)[1]
    text = re.sub(r"\s+", "", text)
    if not text:
        return b""
    text += "=" * (-len(text) % 4)
    return base64.b64decode(text)


def _screenshot_kind(value: Any) -> str:
    kind = str(value or "jpg").strip().lower()
    return "png" if kind == "png" else "jpg"


def normalize_screenshots(screenshots: Any) -> list[ExportImage]:
    """Coerce flexible screenshot metadata into :class:`ExportImage` objects.

    Accepted per item: ``ExportImage``, or a mapping with ``title`` (or
    ``requirementTitle`` + ``screenTitle``), ``kind`` (png/jpg/jpeg) and data
    in ``data`` / ``bytes`` / ``dataBytes`` (bytes) or ``data`` / ``base64`` /
    ``dataBase64`` / ``dataUrl`` / ``dataURL`` (base64 or data URL).
    """
    if not screenshots:
        return []
    result: list[ExportImage] = []
    for item in screenshots:
        if isinstance(item, ExportImage):
            result.append(item)
            continue
        if not isinstance(item, Mapping):
            continue
        title = item.get("title")
        if title is None:
            requirement_title = item.get("requirementTitle")
            screen_title = item.get("screenTitle")
            if requirement_title is not None and screen_title is not None:
                title = f"{requirement_title} · {screen_title}"
            else:
                title = screen_title if screen_title is not None else ""
        kind = _screenshot_kind(item.get("kind") or item.get("mimeType"))
        raw = item.get("data", item.get("bytes", item.get("dataBytes")))
        if raw is None:
            raw = item.get("dataBase64", item.get("base64"))
        if raw is None:
            raw = item.get("dataUrl", item.get("dataURL", item.get("data_url")))
        if isinstance(raw, (bytes, bytearray, memoryview)):
            data = bytes(raw)
        elif isinstance(raw, (list, tuple)):
            data = bytes(int(v) & 0xFF for v in raw)
        elif isinstance(raw, str):
            if raw.startswith("data:"):
                header = raw.split(",", 1)[0].lower()
                if "png" in header:
                    kind = "png"
            try:
                data = _decode_base64_data(raw)
            except (binascii.Error, ValueError) as exc:
                raise ValueError(f"截图数据不是有效的 base64: {exc}") from exc
        else:
            continue
        result.append(ExportImage(title=str(title), data=data, kind=kind))
    return result


def _safe_json_array(value: Any) -> list[Any]:
    if not value:
        return []
    try:
        import json

        parsed = json.loads(value)
    except Exception:
        return []
    return parsed if isinstance(parsed, list) else []


def load_prd_screenshot_images(
    db: sqlite3.Connection,
    project_id: str,
    version_id: str,
    workspace_path: str | os.PathLike[str],
) -> list[ExportImage]:
    """Port of ipc.ts ``readPrdExportImages``.

    Reads the PRD's stored screenshots through their ``filePath`` relative to
    the workspace root.  Paths escaping the workspace are skipped, as are
    missing/unreadable files (a removed screenshot must not break the export).
    """
    if not workspace_path:
        return []
    row = db.execute(
        "SELECT screenshots_json FROM prd_documents WHERE project_id = ? AND version_id = ?",
        (project_id, version_id),
    ).fetchone()
    if row is None:
        return []
    root = Path(workspace_path).resolve()
    images: list[ExportImage] = []
    for shot in _safe_json_array(row["screenshots_json"]):
        if not isinstance(shot, Mapping):
            continue
        file_path = shot.get("filePath")
        if not isinstance(file_path, str) or not file_path:
            continue
        try:
            absolute = Path(file_path)
            if not absolute.is_absolute():
                absolute = root / absolute
            absolute = absolute.resolve(strict=True)
        except (OSError, ValueError):
            continue
        if absolute == root or root not in absolute.parents:
            continue
        try:
            data = absolute.read_bytes()
        except OSError:
            continue
        title = f"{shot.get('requirementTitle', '')} · {shot.get('screenTitle', '')}"
        kind = "png" if absolute.suffix.lower() == ".png" else "jpg"
        images.append(ExportImage(title=title, data=data, kind=kind))
    return images


# ---------------------------------------------------------------------------
# Heading extraction (port of src/shared/markdownOutline.ts)
# ---------------------------------------------------------------------------

_SLUG_STRIP = frozenset(
    "`~!@#$%^&*()+=<>?,.;:'\"[]{}|\\/，。；：？！、（）【】《》“”‘’"
)
_HEADING_LINE_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_FENCE_LINE_RE = re.compile(r"^(`{3,}|~{3,})")


def extract_markdown_headings(
    markdown: str, id_prefix: str = "", max_level: int = 4
) -> list[dict[str, Any]]:
    """Same heading ids as the TypeScript preview / export renderers."""
    headings: list[dict[str, Any]] = []
    counts: dict[str, int] = {}
    fence: str | None = None
    for line in str(markdown or "").replace("\r\n", "\n").split("\n"):
        trimmed = _js_trim(line)
        fence_match = _FENCE_LINE_RE.match(trimmed)
        if fence_match:
            marker = fence_match.group(1)[0]
            if not fence:
                fence = marker
            elif fence == marker:
                fence = None
            continue
        if fence:
            continue
        match = _HEADING_LINE_RE.match(line)
        if not match:
            continue
        level = len(match.group(1))
        if level > max_level:
            continue
        text = delivery_spec.strip_markdown_inline(match.group(2))
        if not text:
            continue
        base = (
            delivery_spec.strip_markdown_inline(text)
            .lower()
        )
        base = "".join(ch for ch in base if ch not in _SLUG_STRIP)
        base = re.sub(r"\s+", "-", base)
        base = re.sub(r"-+", "-", base)
        base = re.sub(r"^-|-$", "", base)
        base = base or "section"
        seen = counts.get(base, 0) + 1
        counts[base] = seen
        headings.append(
            {
                "id": f"{id_prefix}{base}{'-' + str(seen) if seen > 1 else ''}",
                "text": text,
                "level": level,
            }
        )
    return headings


def _build_markdown_toc(markdown: str) -> str:
    return "\n".join(
        f"{'  ' * max(0, heading['level'] - 1)}- [{heading['text']}](#{heading['id']})"
        for heading in extract_markdown_headings(markdown, "", 4)
    )


def _with_markdown_toc(markdown: str) -> str:
    toc = _build_markdown_toc(markdown)
    if not toc:
        return markdown
    lines = re.split(r"\r?\n", markdown)
    # Insert after the document title and its metadata blockquote.
    insert_at = 0
    if lines and re.match(r"^#\s+", lines[0] or ""):
        insert_at = 1
        while insert_at < len(lines) and (
            _js_trim(lines[insert_at]) == "" or _js_trim(lines[insert_at]).startswith(">")
        ):
            insert_at += 1
    lines[insert_at:insert_at] = ["", "**目录**", "", toc, ""]
    return "\n".join(lines)


def _prd_sections_to_markdown(sections: Iterable[Mapping[str, Any]]) -> str:
    return "\n\n".join(
        f"## {section.get('title', '')}\n\n{_js_trim(section.get('body') or '')}"
        for section in sections
    )


# ---------------------------------------------------------------------------
# marked v18.4.2 (gfm: true, breaks: true) subset
# ---------------------------------------------------------------------------

_FENCE_OPEN_RE = re.compile(r"^( {0,3})(`{3,}|~{3,})([^\n]*)$")
_ATX_RE = re.compile(r"^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$")
_HR_RE = re.compile(r"^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$")
_SETEXT_RE = re.compile(r"^ {0,3}(=+|-+)[ \t]*$")
_BLOCKQUOTE_RE = re.compile(r"^ {0,3}> ?")
_LIST_LINE_RE = re.compile(r"^( {0,3})([*+-]|\d{1,9}[.)])(?:([ \t]+)(.*)|[ \t]*)$")
_TABLE_ALIGN_RE = re.compile(
    r"^ {0,3}((?:\| *)?:?-+:? *(?:\| *:?-+:? *)*(?:\| *)?)$"
)
_DELIM_ROW_RE = re.compile(r"^:?-+:?$")
_MASKED_BLANK_RE = re.compile(r"^[ \t]*$")

_BLOCK_TAGS = (
    "address|article|aside|base|basefont|blockquote|body|caption|center|col|"
    "colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|"
    "form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|"
    "menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|"
    "summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul"
)
_HTML_BLOCK_OPEN_RE = re.compile(
    r"^ {0,3}(?:"
    r"<(script|pre|style|textarea)(?:[\s>]|$)"
    r"|<!--"
    r"|<\?"
    r"|<![A-Za-z]"
    r"|<!\[CDATA\["
    r"|</?(?:" + _BLOCK_TAGS + r")(?:[ \t]+|/?>|$)"
    r")",
    re.IGNORECASE,
)

_TAG_RE = re.compile(
    r"(?:"
    r"<!--[\s\S]*?-->"
    r"|</[A-Za-z][A-Za-z0-9-]*\s*>"
    r"|<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:\"[^\"]*\"|'[^']*'|[^\s\"'=<>`]+))?)*\s*/?>"
    r"|<\?[\s\S]*?\?>"
    r"|<![A-Za-z]+\s[\s\S]*?>"
    r"|<!\[CDATA\[[\s\S]*?\]\]>"
    r")"
)
_AUTOLINK_RE = re.compile(
    r"<("
    r"[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\x00-\x1f <>]*"
    r"|[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?"
    r"(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+"
    r")>"
)
_EMAIL_DOMAIN = r"[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+"
_EMAIL_RE = re.compile(r"[A-Za-z0-9._+-]+@" + _EMAIL_DOMAIN)
_URL_SEARCH_RE = re.compile(
    r"(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP])://|www\.|"
    r"[A-Za-z0-9._+-]+@" + _EMAIL_DOMAIN
)


def _is_blank(line: str) -> bool:
    return line.strip(" \t") == ""


def _indent_width(line: str) -> int:
    width = 0
    for ch in line:
        if ch == " ":
            width += 1
        elif ch == "\t":
            width += 4 - (width % 4)
        else:
            break
    return width


def _strip_indent(line: str, width: int) -> str:
    """Remove up to ``width`` columns of leading spaces/tabs."""
    col = 0
    index = 0
    while index < len(line) and col < width:
        ch = line[index]
        if ch == " ":
            col += 1
            index += 1
        elif ch == "\t":
            step = 4 - (col % 4)
            if col + step > width:
                # A tab straddles the cut: leave its remaining columns as spaces.
                return " " * (col + step - width) + line[index + 1:]
            col += step
            index += 1
        else:
            break
    return line[index:]


def _split_cells(table_row: str, count: int | None = None) -> list[str]:
    """Port of marked's ``splitCells``."""
    out: list[str] = []
    current: list[str] = []
    for index, ch in enumerate(table_row):
        if ch == "|":
            escaped = False
            back = index - 1
            while back >= 0 and table_row[back] == "\\":
                escaped = not escaped
                back -= 1
            if escaped:
                current.append("|")
            else:
                current.append(" |")
        else:
            current.append(ch)
    cells = "".join(current).split(" |")
    content_re = re.compile(r"[^ \t\r\n]")
    if cells and not content_re.search(cells[0]):
        cells.pop(0)
    if cells and not content_re.search(cells[-1]):
        cells.pop()
    if count:
        if len(cells) > count:
            del cells[count:]
        while len(cells) < count:
            cells.append("")
    for i, cell in enumerate(cells):
        start_match = content_re.search(cell)
        if start_match is None:
            cells[i] = ""
            continue
        start = start_match.start()
        end = len(cell)
        while end > 0 and content_re.match(cell[end - 1]) is None:
            end -= 1
        cells[i] = cell[start:end].replace("\\|", "|")
    return cells


def _normalize_label(label: str) -> str:
    text = _js_trim(label)
    text = re.sub(r"[ \t\r\n]+", " ", text)
    return text.lower().upper().lower()


def _skip_code_span(src: str, i: int) -> int:
    """Given ``src[i] == '`'`` return the index after a closed code span or run."""
    run_end = i
    while run_end < len(src) and src[run_end] == "`":
        run_end += 1
    length = run_end - i
    j = run_end
    while j < len(src):
        if src[j] == "`":
            k = j
            while k < len(src) and src[k] == "`":
                k += 1
            if k - j == length:
                return k
            j = k
            continue
        j += 1
    return run_end


def _match_codespan(src: str, i: int) -> tuple[dict[str, Any], int] | None:
    if src[i] != "`":
        return None
    run_end = i
    while run_end < len(src) and src[run_end] == "`":
        run_end += 1
    length = run_end - i
    j = run_end
    while j < len(src):
        if src[j] == "`":
            k = j
            while k < len(src) and src[k] == "`":
                k += 1
            if k - j == length:
                raw = src[i:k]
                text = src[run_end:j].replace("\n", " ")
                if (
                    text.strip(" ") != ""
                    and text.startswith(" ")
                    and text.endswith(" ")
                ):
                    text = text[1:-1]
                return {"type": "codespan", "text": text, "raw": raw}, k
            j = k
            continue
        j += 1
    return None


def _find_label_end(src: str, open_index: int) -> int:
    """Return the index of the ``]`` matching ``src[open_index] == '['``."""
    depth = 0
    i = open_index + 1
    n = len(src)
    while i < n:
        ch = src[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "`":
            i = _skip_code_span(src, i)
            continue
        if ch == "[":
            depth += 1
        elif ch == "]":
            if depth == 0:
                return i
            depth -= 1
        i += 1
    return -1


def _parse_destination(src: str, pos: int) -> tuple[str, int] | None:
    """Parse an inline-link destination starting at ``pos`` (after whitespace)."""
    n = len(src)
    i = pos
    while i < n and src[i] in " \t\n":
        i += 1
    if i >= n:
        return None
    if src[i] == "<":
        end = i + 1
        while end < n and src[end] not in "\n<>":
            if src[end] == "\\" and end + 1 < n:
                end += 2
                continue
            end += 1
        if end >= n or src[end] != ">":
            return None
        return src[i + 1:end], end + 1
    start = i
    depth = 0
    while i < n:
        ch = src[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            if depth == 0:
                break
            depth -= 1
        elif ch in " \t\n":
            break
        i += 1
    return src[start:i], i


def _parse_link_at(
    src: str,
    i: int,
    is_image: bool,
    links: Mapping[str, Mapping[str, str]],
    in_link: bool,
) -> dict[str, Any] | None:
    """Parse an inline or reference link/image at ``src[i]`` (``!`` for images)."""
    bracket = i + 1 if is_image else i
    if bracket >= len(src) or src[bracket] != "[":
        return None
    label_close = _find_label_end(src, bracket)
    if label_close < 0:
        return None
    label = src[bracket + 1:label_close]
    after = label_close + 1
    href: str | None = None
    title = ""
    end = after
    if after < len(src) and src[after] == "(":
        dest = _parse_destination(src, after + 1)
        if dest is None:
            return None
        href, pos = dest
        n = len(src)
        while pos < n and src[pos] in " \t\n":
            pos += 1
        if pos < n and src[pos] in '"\'(':
            opener = src[pos]
            closer = ")" if opener == "(" else opener
            j = pos + 1
            while j < n:
                if src[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if src[j] == closer:
                    break
                j += 1
            if j >= n:
                return None
            title = src[pos + 1:j]
            pos = j + 1
            while pos < n and src[pos] in " \t\n":
                pos += 1
        if pos >= n or src[pos] != ")":
            return None
        end = pos + 1
        if href.startswith("<") and href.endswith(">"):
            href = href[1:-1]
        href = _unescape_markdown_punctuation(href)
        title = _unescape_markdown_punctuation(title)
    elif after < len(src) and src[after] == "[":
        ref_close = src.find("]", after + 1)
        if ref_close < 0:
            return None
        ref = src[after + 1:ref_close]
        if ref == "":
            ref = label
        found = links.get(_normalize_label(ref))
        if not found:
            return None
        href = found.get("href", "")
        title = found.get("title", "") or ""
        end = ref_close + 1
    else:
        found = links.get(_normalize_label(label))
        if not found:
            return None
        href = found.get("href", "")
        title = found.get("title", "") or ""
        end = after
    tokens = _parse_inline(label, links, in_link=True)
    if not is_image and _tokens_contain_link(tokens):
        return None
    return {
        "type": "image" if is_image else "link",
        "href": href if href is not None else "",
        "title": title or "",
        "text": _plain_text_tokens(tokens),
        "tokens": tokens,
        "raw": src[i:end],
        "raw_len": end - i,
        "autolink": False,
    }


def _tokens_contain_link(tokens: Sequence[Mapping[str, Any]]) -> bool:
    for token in tokens:
        if token.get("type") == "link" and not token.get("autolink"):
            return True
        children = token.get("tokens")
        if children and _tokens_contain_link(children):
            return True
    return False


def _plain_text_tokens(tokens: Sequence[Mapping[str, Any]]) -> str:
    """TextRenderer-ish plain text (used for image alt attributes)."""
    parts: list[str] = []
    for token in tokens:
        kind = token.get("type")
        if kind in ("text", "escape", "codespan", "html"):
            parts.append(str(token.get("text", "")))
        elif kind in ("strong", "em", "del", "link", "image"):
            if token.get("tokens") is not None:
                parts.append(_plain_text_tokens(token["tokens"]))
            else:
                parts.append(str(token.get("text", "")))
        elif kind == "br":
            parts.append("\n")
        elif kind == "checkbox":
            parts.append(str(token.get("raw", "")))
    return "".join(parts)


def _delim_group(src: str, pos: int, run: int, delim: str) -> str | None:
    """Classify a delimiter run like marked's emStrong / del right-delim rules."""
    prev = src[pos - 1] if pos > 0 else ""
    nxt = src[pos + run] if pos + run < len(src) else ""
    gfm = delim in ("*", "_")
    punct_prev = _is_unicode_punct(prev, gfm=gfm)
    punct_next = _is_unicode_punct(nxt, gfm=gfm)
    space_prev = prev == "" or _js_isspace(prev)
    space_next = nxt == "" or _js_isspace(nxt)

    # (1) punctuation before, whitespace/end after -> close only
    if prev and punct_prev and prev != delim and (space_next or nxt == ""):
        # GFM lookahead may skip tildes before whitespace/end
        rest = src[pos + run:]
        if delim in ("*", "_"):
            rest = rest.lstrip("~")
        if rest == "" or _js_isspace(rest[0]):
            return "close_only"
    # (2) non-punct/space before, punctuation/space/end after -> close only
    if prev and not _is_punct_or_space(prev, gfm=gfm) and (space_next or punct_next or nxt == ""):
        rest = src[pos + run:]
        if delim in ("*", "_"):
            rest = rest.lstrip("~")
        if rest == "" or _is_punct_or_space(rest[0], gfm=gfm):
            return "close_only"
    # (3) punctuation/space before, non-punct/space after -> open only
    if (space_prev or punct_prev) and prev != delim and nxt and not _is_punct_or_space(nxt, gfm=gfm):
        return "open_only"
    # (4) whitespace before, punctuation after -> open only
    if space_prev and prev != "" and nxt:
        rest = src[pos + run:]
        if delim in ("*", "_"):
            rest = rest.lstrip("~")
        if rest and _is_unicode_punct(rest[0], gfm=gfm):
            return "open_only"
    # (5) punctuation before and after -> either
    if prev and punct_prev and prev != delim and nxt:
        rest = src[pos + run:]
        if delim in ("*", "_"):
            rest = rest.lstrip("~")
        if rest and _is_unicode_punct(rest[0], gfm=gfm):
            return "either"
    # (6) non-punct/space on both sides -> either (not for `_`)
    if delim != "_" and prev and nxt and not _is_punct_or_space(prev, gfm=gfm) and not _is_punct_or_space(nxt, gfm=gfm):
        return "either"
    return None


def _try_emstrong(
    src: str,
    i: int,
    links: Mapping[str, Mapping[str, str]],
    in_link: bool = False,
) -> tuple[dict[str, Any], int] | None:
    """Port of marked's ``emStrong`` tokenizer for one delimiter run."""
    delim = src[i]
    n = len(src)
    j = i
    while j < n and src[j] == delim:
        j += 1
    left_len = j - i
    next_ch = src[j] if j < n else ""
    prev_ch = src[i - 1] if i > 0 else ""
    # emStrongLDelim needs a following non-space character (punct or text).
    if not next_ch or _js_isspace(next_ch):
        return None

    # Left-delimiter preconditions (mirrors emStrongLDelim + the early guard).
    next_is_punct = bool(next_ch) and _is_unicode_punct(next_ch, gfm=True)
    if next_is_punct and prev_ch and not _is_unicode_punct(prev_ch, gfm=True):
        return None
    if (
        delim == "_"
        and next_ch
        and not _is_punct_or_space(next_ch, gfm=True)
        and prev_ch
        and (unicodedata.category(prev_ch)[0] in ("L", "N"))
    ):
        return None

    # The opener may sit in the middle of a run when earlier chars were text.
    run_start = i
    while run_start > 0 and src[run_start - 1] == delim:
        run_start -= 1
    run_prev = src[run_start - 1] if run_start > 0 else ""
    run_len = i - run_start + left_len
    mid_run = prev_ch == delim
    prev = run_prev
    prev_punct = prev == "" or _is_unicode_punct(prev, gfm=True) or prev in "*_"
    prev_space = prev == "" or _js_isspace(prev)
    if next_is_punct and prev and not prev_punct:
        return None
    opener_can_close = bool(_js_trim(run_prev)) and (
        bool(next_is_punct) or (delim == "*" and not prev_punct)
    )

    delim_total = left_len
    mid_delim_total = 0
    mid_open_total = 0
    mid_open_length = 0
    p = i + left_len
    while p < n:
        ch = src[p]
        if ch == "\\" and p + 1 < n and src[p + 1] in _ASCII_PUNCT:
            p += 2
            continue
        if ch == "`":
            p = _skip_code_span(src, p)
            continue
        if ch in "![" and src[p:].startswith("![" if ch == "!" else "["):
            parsed = None
            try:
                parsed = _parse_link_at(src, p, ch == "!", links, True)
            except Exception:
                parsed = None
            if parsed:
                p += int(parsed.get("raw_len", 1))
                continue
        if ch == "<":
            m = _TAG_RE.match(src, p) or _AUTOLINK_RE.match(src, p)
            if m:
                p = m.end()
                continue
        if ch != delim:
            p += 1
            continue
        run_end = p
        while run_end < n and src[run_end] == delim:
            run_end += 1
        run = run_end - p
        group = _delim_group(src, p, run, delim)
        if group is None:
            p = run_end
            continue
        if group == "open_only":
            delim_total += run
            p = run_end
            continue
        closes_run = run > delim_total - left_len
        closes_mid = run <= mid_open_total and bool(
            (mid_open_length + run) % 3 or not (mid_open_length % 3 or run % 3)
        )
        if group == "either" or (opener_can_close and closes_run):
            if run_len % 3 and not ((run_len + run) % 3):
                if mid_run and group == "either":
                    break
                if closes_mid:
                    mid_delim_total -= run
                    mid_open_total -= run
                else:
                    mid_delim_total += run
                    if group == "either":
                        mid_open_total += run
                        mid_open_length = run
                p = run_end
                continue
        if closes_mid and delim_total <= run:
            break
        delim_total -= run
        if closes_run:
            mid_open_total = 0
        if delim_total > 0:
            p = run_end
            continue
        r_used = min(run, run + delim_total + mid_delim_total)
        raw = src[i:p + r_used]
        if min(left_len, r_used) % 2:
            kind = "em"
            inner = raw[1:-1]
        else:
            kind = "strong"
            inner = raw[2:-2]
        return {
            "type": kind,
            "raw": raw,
            "raw_len": len(raw),
            "text": inner,
            "tokens": _parse_inline(inner, links, in_link=in_link),
        }, len(raw)
    return None


def _try_del(
    src: str,
    i: int,
    links: Mapping[str, Mapping[str, str]],
    in_link: bool = False,
) -> tuple[dict[str, Any], int] | None:
    if src[i] != "~":
        return None
    n = len(src)
    j = i
    while j < n and src[j] == "~":
        j += 1
    left_len = j - i
    if left_len not in (1, 2):
        return None
    next_ch = src[j] if j < n else ""
    prev_ch = src[i - 1] if i > 0 else ""
    if not next_ch or _js_isspace(next_ch):
        return None
    if _is_unicode_punct(next_ch) and prev_ch and not _js_isspace(prev_ch) and not _is_unicode_punct(prev_ch):
        # `a~` before punctuation still opens unless the opener is not left-flanking
        pass
    p = j
    while p < n:
        ch = src[p]
        if ch == "\\" and p + 1 < n and src[p + 1] in _ASCII_PUNCT:
            p += 2
            continue
        if ch == "`":
            p = _skip_code_span(src, p)
            continue
        if ch != "~":
            p += 1
            continue
        run_end = p
        while run_end < n and src[run_end] == "~":
            run_end += 1
        run = run_end - p
        if run != left_len:
            p = run_end
            continue
        group = _delim_group(src, p, run, "~")
        if group in ("close_only", "either"):
            raw = src[i:run_end]
            inner = src[j:p]
            return {
                "type": "del",
                "raw": raw,
                "raw_len": len(raw),
                "text": inner,
                "tokens": _parse_inline(inner, links, in_link=in_link),
            }, len(raw)
        p = run_end
    return None


def _backpedal_url(text: str) -> str:
    while text:
        last = text[-1]
        if last in "?!.,:;*_'\"~":
            text = text[:-1]
            continue
        if last == "&":
            text = text[:-1]
            continue
        if last == ")" and text.count("(") < text.count(")"):
            text = text[:-1]
            continue
        break
    return text


def _try_url(src: str, i: int, in_link: bool) -> tuple[dict[str, Any], int] | None:
    if in_link:
        return None
    rest = src[i:]
    prev = src[i - 1] if i > 0 else ""
    m = re.match(r"(?i)(?:https?|ftp)://", rest)
    if m:
        if prev and prev.isalpha():
            return None
        matched = re.match(r"(?i)(?:https?|ftp)://[^\s<]*", rest)
        if not matched:
            return None
        text = _backpedal_url(matched.group(0))
        if len(text) <= len(m.group(0)):
            return None
        return {
            "type": "link",
            "href": text,
            "title": "",
            "text": text,
            "tokens": [{"type": "text", "text": text, "escaped": False}],
            "autolink": True,
            "raw": text,
            "raw_len": len(text),
        }, len(text)
    if rest.startswith("www."):
        if prev and prev not in "*_~(" and not _js_isspace(prev):
            return None
        matched = re.match(r"www\.[^\s<]*", rest)
        if not matched:
            return None
        text = _backpedal_url(matched.group(0))
        if len(text) <= 4:
            return None
        return {
            "type": "link",
            "href": "http://" + text,
            "title": "",
            "text": text,
            "tokens": [{"type": "text", "text": text, "escaped": False}],
            "autolink": True,
            "raw": text,
            "raw_len": len(text),
        }, len(text)
    matched = re.match(r"[A-Za-z0-9._+-]+@" + _EMAIL_DOMAIN, rest)
    if matched and "@" in matched.group(0):
        text = matched.group(0)
        # Do not start an e-mail in the middle of a longer local part.
        if prev and re.match(r"[A-Za-z0-9._+-]", prev):
            return None
        return {
            "type": "link",
            "href": "mailto:" + text,
            "title": "",
            "text": text,
            "tokens": [{"type": "text", "text": text, "escaped": False}],
            "autolink": True,
            "raw": text,
            "raw_len": len(text),
        }, len(text)
    return None


def _push_text(tokens: list[dict[str, Any]], text: str, raw: str, escaped: bool = False) -> None:
    if not text:
        return
    if tokens and tokens[-1].get("type") == "text" and bool(tokens[-1].get("escaped")) == escaped:
        tokens[-1]["text"] += text
        tokens[-1]["raw"] += raw
    else:
        tokens.append({"type": "text", "text": text, "raw": raw, "escaped": escaped})


_SPECIAL_START = frozenset("\\<![`*_~\n")


def _parse_inline(
    src: str,
    links: Mapping[str, Mapping[str, str]],
    in_link: bool = False,
    in_raw_block: bool = False,
) -> list[dict[str, Any]]:
    tokens: list[dict[str, Any]] = []
    i = 0
    n = len(src)
    while i < n:
        ch = src[i]

        # escape
        if ch == "\\" and i + 1 < n and src[i + 1] in _ASCII_PUNCT:
            tokens.append({"type": "escape", "text": src[i + 1], "raw": src[i:i + 2]})
            i += 2
            continue

        # <tag> / autolink
        if ch == "<":
            m = _TAG_RE.match(src, i)
            if m:
                tokens.append({"type": "html", "text": m.group(0), "raw": m.group(0)})
                i = m.end()
                continue
            m = _AUTOLINK_RE.match(src, i)
            if m:
                inner = m.group(1)
                href = ("mailto:" + inner) if ("@" in inner and ":" not in inner) else inner
                tokens.append(
                    {
                        "type": "link",
                        "href": href,
                        "title": "",
                        "text": inner,
                        "tokens": [{"type": "text", "text": inner, "escaped": False}],
                        "autolink": True,
                        "raw": m.group(0),
                        "raw_len": m.end() - i,
                    }
                )
                i = m.end()
                continue

        # image / link / reference
        if ch == "!" and i + 1 < n and src[i + 1] == "[":
            parsed = _parse_link_at(src, i, True, links, in_link)
            if parsed:
                tokens.append(parsed)
                i += int(parsed["raw_len"])
                continue
        if ch == "[":
            parsed = _parse_link_at(src, i, False, links, in_link)
            if parsed:
                tokens.append(parsed)
                i += int(parsed["raw_len"])
                continue

        # emphasis / strong
        if ch in "*_":
            found = _try_emstrong(src, i, links, in_link)
            if found:
                tokens.append(found[0])
                i += found[1]
                continue
            _push_text(tokens, ch, ch)
            i += 1
            continue

        # code span
        if ch == "`":
            found_code = _match_codespan(src, i)
            if found_code:
                tokens.append(found_code[0])
                i = found_code[1]
                continue
            _push_text(tokens, ch, ch)
            i += 1
            continue

        # hard break / newline (breaks: true)
        if ch == "\n":
            rest = i + 1
            while rest < n and src[rest] in " \t":
                rest += 1
            if rest < n:
                tokens.append({"type": "br", "raw": src[i:rest]})
                i = rest
                continue
            _push_text(tokens, "\n", "\n")
            i = n
            continue
        if ch == " ":
            end_spaces = i
            while end_spaces < n and src[end_spaces] == " ":
                end_spaces += 1
            if end_spaces < n and src[end_spaces] == "\n":
                rest = end_spaces + 1
                while rest < n and src[rest] in " \t":
                    rest += 1
                if rest < n:
                    tokens.append({"type": "br", "raw": src[i:rest]})
                    i = rest
                    continue
            if end_spaces < n and src[end_spaces] == "\n":
                # trailing newline with only whitespace after it: no break token
                pass
            _push_text(tokens, src[i:end_spaces], src[i:end_spaces])
            i = end_spaces
            continue
        if ch == "\\" and i + 1 < n and src[i + 1] == "\n":
            rest = i + 2
            while rest < n and src[rest] in " \t":
                rest += 1
            if rest < n:
                tokens.append({"type": "br", "raw": src[i:rest]})
                i = rest
                continue
            _push_text(tokens, "\\\n", "\\\n")
            i += 2
            continue

        # strikethrough
        if ch == "~":
            found_del = _try_del(src, i, links, in_link)
            if found_del:
                tokens.append(found_del[0])
                i += found_del[1]
                continue
            _push_text(tokens, ch, ch)
            i += 1
            continue

        # GFM url / e-mail
        if ch in "hHfFwW" or ch == "@" or ch.isalnum():
            found_url = _try_url(src, i, in_link)
            if found_url:
                tokens.append(found_url[0])
                i += found_url[1]
                continue

        # plain text until the next possible inline construct
        j = i + 1
        while j < n:
            cj = src[j]
            if cj in _SPECIAL_START:
                break
            if cj == " ":
                k = j
                while k < n and src[k] == " ":
                    k += 1
                if k < n and src[k] == "\n":
                    break
            m = _URL_SEARCH_RE.search(src, j)
            if m and m.start() == j:
                break
            j += 1
        chunk = src[i:j]
        _push_text(tokens, chunk if in_raw_block else decode_numeric_character_references(chunk), chunk, in_raw_block)
        i = j
    return tokens


def _render_inline_tokens(tokens: Sequence[Mapping[str, Any]]) -> str:
    out: list[str] = []
    for token in tokens:
        kind = token.get("type")
        if kind == "text":
            out.append(str(token.get("text", "")) if token.get("escaped") else escape_html_entities(str(token.get("text", ""))))
        elif kind == "escape":
            out.append(escape_html_entities(str(token.get("text", ""))))
        elif kind == "html":
            out.append(str(token.get("text", "")))
        elif kind == "codespan":
            out.append("<code>" + escape_html_entities(str(token.get("text", "")), True) + "</code>")
        elif kind == "br":
            out.append("<br>")
        elif kind == "strong":
            out.append("<strong>" + _render_inline_tokens(token.get("tokens") or []) + "</strong>")
        elif kind == "em":
            out.append("<em>" + _render_inline_tokens(token.get("tokens") or []) + "</em>")
        elif kind == "del":
            out.append("<del>" + _render_inline_tokens(token.get("tokens") or []) + "</del>")
        elif kind == "link":
            out.append(_render_link_token(token))
        elif kind == "image":
            out.append(_render_image_token(token))
        elif kind == "checkbox":
            out.append(str(token.get("raw", "")))
    return "".join(out)


def _render_link_token(token: Mapping[str, Any]) -> str:
    autolink = bool(token.get("autolink"))
    if autolink:
        parsed_text = escape_html_entities(str(token.get("text", "")), True)
    else:
        parsed_text = _render_inline_tokens(token.get("tokens") or [])
    clean = _clean_url(str(token.get("href", "")))
    if clean is None:
        return parsed_text
    href = escape_html_entities(clean, autolink)
    out = '<a href="' + href + '"'
    title = token.get("title") or ""
    if title:
        out += ' title="' + escape_html_entities(str(title)) + '"'
    out += ">" + parsed_text + "</a>"
    return out


def _render_image_token(token: Mapping[str, Any]) -> str:
    tokens = token.get("tokens")
    if tokens is not None:
        text = _plain_text_tokens(tokens)
    else:
        text = str(token.get("text", ""))
    clean = _clean_url(str(token.get("href", "")))
    if clean is None:
        return escape_html_entities(text)
    out = '<img src="' + escape_html_entities(clean) + '" alt="' + escape_html_entities(text) + '"'
    title = token.get("title") or ""
    if title:
        out += ' title="' + escape_html_entities(str(title)) + '"'
    out += ">"
    return out


_INLINE_HEADING_RE = re.compile(r"<h([1-6])([^>]*)>([\s\S]*?)</h\1>")


class _BlockParser:
    def __init__(self, text: str, links: dict[str, dict[str, str]]):
        self.lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
        self.n = len(self.lines)
        self.i = 0
        self.links = links

    # -- helpers ---------------------------------------------------------
    def _parse_inner(self, text: str) -> list[dict[str, Any]]:
        return _BlockParser(text, self.links).parse()

    def _is_table_delimiter(self, line: str) -> bool:
        if "|" not in line and ":" not in line:
            return False
        m = _TABLE_ALIGN_RE.match(line)
        if not m:
            return False
        try:
            aligns = self._parse_aligns(m.group(1))
            return len(aligns) > 0
        except Exception:
            return False

    @staticmethod
    def _parse_aligns(delimiter: str) -> list[str | None]:
        text = re.sub(r"^\|", "", delimiter)
        text = re.sub(r"\| *$", "", text)
        result: list[str | None] = []
        for raw in text.split("|"):
            cell = raw.strip(" ")
            if re.match(r"^-+: *$", cell):
                result.append("right")
            elif re.match(r"^:-+: *$", cell):
                result.append("center")
            elif re.match(r"^:-+ *$", cell):
                result.append("left")
            else:
                result.append(None)
        return result

    def _table_start(self, idx: int) -> dict[str, Any] | None:
        if idx + 1 >= self.n:
            return None
        header_line = self.lines[idx]
        if _is_blank(header_line) or header_line.startswith("    ") or header_line.startswith("\t"):
            return None
        if not re.match(r"^ *\S", header_line):
            return None
        delimiter = self.lines[idx + 1]
        if not self._is_table_delimiter(delimiter):
            return None
        headers = _split_cells(header_line.lstrip(" "))
        aligns = self._parse_aligns(delimiter.strip(" "))
        if len(headers) != len(aligns):
            return None
        return {"headers": headers, "aligns": aligns, "delimiter": delimiter}

    def _interrupts_paragraph(self, idx: int) -> bool:
        if idx >= self.n:
            return False
        line = self.lines[idx]
        if _is_blank(line):
            return True
        if re.match(r"^ {0,3}#{1,6}(?:[ \t]|$)", line):
            return True
        if _HR_RE.match(line):
            return True
        if re.match(r"^ {0,3}>", line):
            return True
        fence = _FENCE_OPEN_RE.match(line)
        if fence and not (fence.group(2).startswith("`") and "`" in fence.group(3)):
            return True
        if re.match(r"^ {0,3}(?:[*+-]|0{0,8}1[.)])[ \t]+[^ \t\n]", line):
            return True
        if _HTML_BLOCK_OPEN_RE.match(line):
            return True
        if self._table_start(idx) is not None:
            return True
        return False

    # -- parse loop ------------------------------------------------------
    def parse(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        while self.i < self.n:
            line = self.lines[self.i]

            if _is_blank(line):
                self.i += 1
                continue

            # indented code block
            if _indent_width(line) >= 4:
                code_lines: list[str] = []
                while self.i < self.n:
                    current = self.lines[self.i]
                    if _is_blank(current):
                        code_lines.append("")
                        self.i += 1
                        continue
                    if _indent_width(current) >= 4:
                        code_lines.append(_strip_indent(current, 4))
                        self.i += 1
                        continue
                    break
                while code_lines and code_lines[-1] == "":
                    code_lines.pop()
                if code_lines:
                    text = "\n".join(code_lines) + "\n"
                    out.append({"type": "code", "text": text, "lang": None, "codeBlockStyle": "indented"})
                continue

            # fenced code
            fm = _FENCE_OPEN_RE.match(line)
            if fm:
                indent = len(fm.group(1))
                fence = fm.group(2)
                info = fm.group(3)
                if fence[0] == "`" and "`" in info:
                    fm = None
                else:
                    self.i += 1
                    content_lines: list[str] | None = None
                    close_re = re.compile(
                        r"^ {0,3}" + re.escape(fence[0]) + "{" + str(len(fence)) + r",}[ \t]*$"
                    )
                    collected: list[str] = []
                    found_close = False
                    while self.i < self.n:
                        current = self.lines[self.i]
                        if close_re.match(current):
                            found_close = True
                            self.i += 1
                            break
                        collected.append(current)
                        self.i += 1
                    if collected:
                        if indent:
                            collected = [
                                _strip_indent(cl, indent) if not _is_blank(cl) else cl
                                for cl in collected
                            ]
                        content_lines = "\n".join(collected)
                    lang_raw = _js_trim(info.replace(" ", " ").strip(" \t"))
                    if lang_raw:
                        first = lang_raw.split()[0] if lang_raw.split() else ""
                        lang = _unescape_markdown_punctuation(first)
                    else:
                        lang = ""
                    text_out = "" if content_lines is None else content_lines + "\n"
                    out.append({"type": "code", "text": text_out, "lang": lang or None})
                    continue

            # ATX heading
            hm = _ATX_RE.match(line)
            if hm:
                depth = len(hm.group(1))
                text = _js_trim(hm.group(2))
                if text.endswith("#"):
                    trimmed = text.rstrip("#")
                    if not trimmed or trimmed[-1] in " \t":
                        text = _js_trim(trimmed)
                self.i += 1
                out.append({"type": "heading", "depth": depth, "text": text, "_links": self.links})
                continue

            # horizontal rule
            if _HR_RE.match(line):
                self.i += 1
                out.append({"type": "hr"})
                continue

            # blockquote
            if re.match(r"^ {0,3}>", line):
                inner_lines: list[str] = []
                while self.i < self.n:
                    current = self.lines[self.i]
                    bm = _BLOCKQUOTE_RE.match(current)
                    if bm:
                        inner_lines.append(current[bm.end():])
                        self.i += 1
                        continue
                    if (
                        inner_lines
                        and not _is_blank(current)
                        and not self._starts_nonlazy_block(current, self.i)
                        and not _is_blank(inner_lines[-1])
                    ):
                        inner_lines.append(current)
                        self.i += 1
                        continue
                    break
                out.append({"type": "blockquote", "tokens": self._parse_inner("\n".join(inner_lines))})
                continue

            # list
            list_match = _LIST_LINE_RE.match(line)
            if list_match and not _HR_RE.match(line):
                list_result = self._parse_list()
                if list_result is not None:
                    out.append(list_result)
                    continue

            # HTML block
            if _HTML_BLOCK_OPEN_RE.match(line):
                html_lines: list[str] = []
                while self.i < self.n and not _is_blank(self.lines[self.i]):
                    html_lines.append(self.lines[self.i])
                    self.i += 1
                if html_lines:
                    out.append({"type": "html", "text": "\n".join(html_lines)})
                continue

            # link reference definition
            def_match = re.match(
                r"^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^<>\n]*)>|(\S+))"
                r"(?:[ \t]+(?:\"([^\"]*)\"|'([^']*)'|\(([^)]*)\)))?[ \t]*$",
                line,
            )
            if def_match:
                label = _normalize_label(def_match.group(1))
                href = def_match.group(2) if def_match.group(2) is not None else def_match.group(3)
                title = def_match.group(4) or def_match.group(5) or def_match.group(6) or ""
                if label not in self.links:
                    self.links[label] = {"href": href or "", "title": title}
                self.i += 1
                continue

            # GFM table
            table = self._table_start(self.i)
            if table is not None:
                out.append(self._parse_table(table))
                continue

            # paragraph / setext heading
            para: list[str] = []
            heading_depth: int | None = None
            while self.i < self.n:
                current = self.lines[self.i]
                if _is_blank(current):
                    break
                if para:
                    setext = _SETEXT_RE.match(current)
                    if setext:
                        heading_depth = 1 if setext.group(1)[0] == "=" else 2
                        self.i += 1
                        break
                    if self._interrupts_paragraph(self.i):
                        break
                para.append(current)
                self.i += 1
            if not para:
                # Defensive: never loop forever on an unclassified line.
                para = [line]
                self.i += 1
            if heading_depth is not None:
                text_lines = [_js_trim(p) for p in para]
                text = "\n".join(text_lines)
                if "\n" in text:
                    text = re.sub(r"\n[ \t]+", "\n", text)
                out.append({"type": "heading", "depth": heading_depth, "text": text, "_links": self.links})
            else:
                text = "\n".join(p.lstrip(" \t") for p in para)
                out.append({"type": "paragraph", "text": text, "_links": self.links})
        return out

    def _starts_nonlazy_block(self, line: str, idx: int) -> bool:
        if re.match(r"^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,})", line):
            return True
        if _HR_RE.match(line):
            return True
        if _LIST_LINE_RE.match(line) and not _HR_RE.match(line):
            return True
        if _HTML_BLOCK_OPEN_RE.match(line):
            return True
        return False

    # -- tables ----------------------------------------------------------
    def _parse_table(self, start: dict[str, Any]) -> dict[str, Any]:
        headers: list[str] = start["headers"]
        aligns: list[str | None] = start["aligns"]
        self.i += 2  # header + delimiter
        rows: list[list[dict[str, Any]]] = []
        while self.i < self.n:
            row_line = self.lines[self.i]
            if _is_blank(row_line):
                break
            if re.match(r"^ {0,3}(?:#{1,6}(?:[ \t]|$)|>)", row_line):
                break
            if _HR_RE.match(row_line) or _FENCE_OPEN_RE.match(row_line):
                break
            if _indent_width(row_line) >= 4:
                break
            if re.match(r"^ {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)", row_line):
                break
            if _HTML_BLOCK_OPEN_RE.match(row_line):
                break
            cells = _split_cells(row_line, len(headers))
            rows.append(
                [
                    {"text": cell, "header": False, "align": aligns[k] if k < len(aligns) else None, "_links": self.links}
                    for k, cell in enumerate(cells)
                ]
            )
            self.i += 1
        header_cells = [
            {"text": cell, "header": True, "align": aligns[k] if k < len(aligns) else None, "_links": self.links}
            for k, cell in enumerate(headers)
        ]
        return {"type": "table", "header": header_cells, "align": aligns, "rows": rows}

    # -- lists -----------------------------------------------------------
    def _parse_list(self) -> dict[str, Any] | None:
        first = _LIST_LINE_RE.match(self.lines[self.i])
        if not first:
            return None
        marker = first.group(2)
        ordered = marker[0].isdigit()
        if ordered:
            delim = marker[-1]
            start_num = int(marker[:-1])
        else:
            delim = marker
            start_num = 1
        loose = False
        items: list[dict[str, Any]] = []

        while self.i < self.n:
            current = self.lines[self.i]
            m = _LIST_LINE_RE.match(current)
            if not m or _HR_RE.match(current):
                break
            cmarker = m.group(2)
            if ordered != cmarker[0].isdigit():
                break
            if ordered and cmarker[-1] != delim:
                break
            if not ordered and cmarker != delim:
                break
            base_indent = len(m.group(1))
            spacing = m.group(3)
            content = m.group(4) or ""
            if spacing is None:
                spacing = ""
            rest = spacing + content
            blank_after_marker = rest.strip(" \t") == ""
            if blank_after_marker:
                content_indent = base_indent + len(cmarker) + 1
                item_first = ""
            else:
                lead = len(rest) - len(rest.lstrip(" \t"))
                lead = 1 if lead > 4 else lead
                content_indent = base_indent + len(cmarker) + lead
                item_first = rest[lead:]
            self.i += 1
            item_lines: list[str] = [item_first]
            while self.i < self.n:
                line = self.lines[self.i]
                if _is_blank(line):
                    # Peek past blanks to decide whether the item / list continues.
                    j = self.i
                    while j < self.n and _is_blank(self.lines[j]):
                        j += 1
                    if j >= self.n:
                        self.i = j
                        break
                    nxt = self.lines[j]
                    nm = _LIST_LINE_RE.match(nxt)
                    same_sibling = (
                        nm is not None
                        and not _HR_RE.match(nxt)
                        and len(nm.group(1)) <= 3
                        and (
                            (ordered and nm.group(2)[0].isdigit() and nm.group(2)[-1] == delim)
                            or ((not ordered) and nm.group(2) == delim)
                        )
                        and _indent_width(nxt) < content_indent
                    )
                    if same_sibling:
                        loose = True
                        self.i = j
                        break
                    if _indent_width(nxt) >= content_indent:
                        loose = True
                        item_lines.extend([""] * (j - self.i))
                        self.i = j
                        continue
                    self.i = j
                    break
                if _indent_width(line) < content_indent and _LIST_LINE_RE.match(line) and not _HR_RE.match(line):
                    # A bullet at (or left of) the list margin starts another item.
                    break
                if _indent_width(line) >= content_indent:
                    item_lines.append(_strip_indent(line, content_indent))
                    self.i += 1
                    continue
                if self._starts_nonlazy_block(line, self.i) or _HR_RE.match(line):
                    break
                # lazy continuation of the item's paragraph
                item_lines.append(line)
                self.i += 1
            task = False
            checked = False
            joined = "\n".join(item_lines)
            task_match = re.match(r"^\[([ xX])\][ \t]+\S", joined)
            if task_match:
                task = True
                checked = task_match.group(1) != " "
                joined = re.sub(r"^\[[ xX]\][ \t]+", "", joined, count=1)
            item_tokens = self._parse_inner(joined)
            # Marked turns text tokens into paragraphs when the list is loose.
            items.append(
                {"type": "list_item", "tokens": item_tokens, "task": task, "checked": checked}
            )
        if not items:
            return None
        return {
            "type": "list",
            "ordered": ordered,
            "start": start_num,
            "loose": loose,
            "items": items,
        }


def _parse_markdown(markdown: str) -> list[dict[str, Any]]:
    links: dict[str, dict[str, str]] = {}
    return _BlockParser(markdown, links).parse()


def _render_table(token: Mapping[str, Any]) -> str:
    def cell_html(cell: Mapping[str, Any]) -> str:
        tag = "th" if cell.get("header") else "td"
        align = cell.get("align")
        attrs = f' align="{align}"' if align else ""
        content = _render_inline_tokens(
            _parse_inline(str(cell.get("text", "")), cell.get("_links") or {})
        )
        return f"<{tag}{attrs}>{content}</{tag}>\n"

    header = "".join(cell_html(cell) for cell in token.get("header") or [])
    header_html = f"<thead>\n<tr>\n{header}</tr>\n</thead>\n"
    body_rows = ""
    for row in token.get("rows") or []:
        cells = "".join(cell_html(cell) for cell in row)
        body_rows += f"<tr>\n{cells}</tr>\n"
    body_html = f"<tbody>{body_rows}</tbody>" if body_rows else ""
    return "<table>\n" + header_html + body_html + "</table>\n"


def _render_code(token: Mapping[str, Any]) -> str:
    text = str(token.get("text", ""))
    lang = str(token.get("lang") or "").strip(" \t")
    lang_string = ""
    if lang:
        match = re.match(r"^\S*", lang)
        lang_string = match.group(0) if match else ""
    code = ""
    if text:
        if text.endswith("\n"):
            code = text[:-1] + "\n"
        else:
            code = text + "\n"
    escaped = escape_html_entities(code, True)
    if not lang_string:
        return "<pre><code>" + escaped + "</code></pre>\n"
    return (
        '<pre><code class="language-'
        + escape_html_entities(lang_string)
        + '">'
        + escaped
        + "</code></pre>\n"
    )


def _render_blocks(
    tokens: Sequence[Mapping[str, Any]],
    tight: bool = False,
    first_prefix: str = "",
) -> str:
    out: list[str] = []
    used_prefix = False
    for token in tokens:
        kind = token.get("type")
        if kind == "paragraph":
            inner = _render_inline_tokens(
                _parse_inline(str(token.get("text", "")), token.get("_links") or {})
            )
            if first_prefix and not used_prefix:
                inner = first_prefix + inner
                used_prefix = True
            if tight:
                out.append(inner)
            else:
                out.append("<p>" + inner + "</p>\n")
        elif kind == "heading":
            depth = int(token.get("depth") or 2)
            inner = _render_inline_tokens(
                _parse_inline(str(token.get("text", "")), token.get("_links") or {})
            )
            out.append(f"<h{depth}>{inner}</h{depth}>\n")
        elif kind == "code":
            out.append(_render_code(token))
        elif kind == "hr":
            out.append("<hr>\n")
        elif kind == "html":
            out.append(str(token.get("text", "")))
        elif kind == "blockquote":
            out.append("<blockquote>\n" + _render_blocks(token.get("tokens") or []) + "</blockquote>\n")
        elif kind == "list":
            out.append(_render_list(token))
        elif kind == "table":
            out.append(_render_table(token))
        elif kind == "checkbox":
            out.append(str(token.get("raw", "")))
    return "".join(out)


def _checkbox_html(checked: bool) -> str:
    return "<input " + ('checked="" ' if checked else "") + 'disabled="" type="checkbox"> '


def _render_list(token: Mapping[str, Any]) -> str:
    ordered = bool(token.get("ordered"))
    start = token.get("start", 1)
    tag = "ol" if ordered else "ul"
    start_attr = f' start="{start}"' if ordered and start != 1 else ""
    loose = bool(token.get("loose"))
    body: list[str] = []
    for item in token.get("items") or []:
        item_tokens = item.get("tokens") or []
        prefix = ""
        if item.get("task"):
            prefix = _checkbox_html(bool(item.get("checked")))
        if loose:
            inner = _render_blocks(item_tokens, tight=False, first_prefix=prefix)
        else:
            inner = _render_blocks(item_tokens, tight=True)
            if prefix:
                inner = prefix + inner
        body.append("<li>" + inner + "</li>\n")
    return f"<{tag}{start_attr}>\n" + "".join(body) + f"</{tag}>\n"


def parse_markdown_html(markdown: str) -> str:
    """Return marked v18.4.2 (gfm+breaks) compatible HTML for ``markdown``."""
    return _render_blocks(_parse_markdown(markdown))


# ---------------------------------------------------------------------------
# Canonical document content
# ---------------------------------------------------------------------------


def _get_project_row(db: sqlite3.Connection, project_id: str) -> sqlite3.Row | None:
    return db.execute(
        "SELECT * FROM projects WHERE id = ?", (project_id,)
    ).fetchone()


def _get_version_row(db: sqlite3.Connection, project_id: str, version_id: str) -> sqlite3.Row | None:
    return db.execute(
        "SELECT * FROM versions WHERE id = ? AND project_id = ?", (version_id, project_id)
    ).fetchone()


def _get_business_unit_name(db: sqlite3.Connection, project_id: str, unit_id: Any) -> str:
    if unit_id:
        row = db.execute(
            "SELECT name FROM business_units WHERE id = ? AND project_id = ?",
            (unit_id, project_id),
        ).fetchone()
        if row is not None and row["name"]:
            return str(row["name"])
    return "未归属业务单元"


def _get_brp_row(db: sqlite3.Connection, project_id: str, version_id: str) -> sqlite3.Row | None:
    return db.execute(
        "SELECT * FROM documents WHERE project_id = ? AND version_id = ? AND type = 'BRP' "
        "ORDER BY rowid ASC LIMIT 1",
        (project_id, version_id),
    ).fetchone()


def _get_prd_row(db: sqlite3.Connection, project_id: str, version_id: str) -> sqlite3.Row | None:
    return db.execute(
        "SELECT * FROM prd_documents WHERE project_id = ? AND version_id = ?",
        (project_id, version_id),
    ).fetchone()


def _prd_sections_from_row(row: sqlite3.Row) -> list[dict[str, Any]]:
    raw = row["sections_json"] if "sections_json" in row.keys() else None
    items = _safe_json_array(raw)
    sections: list[dict[str, Any]] = []
    for index, item in enumerate(items):
        if isinstance(item, str):
            section: Mapping[str, Any] = {"id": f"s-{index}", "title": f"章节 {index + 1}", "body": item}
        elif isinstance(item, dict):
            section = item
        else:
            section = {}
        sections.append(
            {
                "id": section.get("id") or f"s-{index}",
                "title": section.get("title") or f"章节 {index + 1}",
                "body": section.get("body") or "",
            }
        )
    return sections


def _confirmation_lines(confirmation: Mapping[str, Any] | None) -> list[str]:
    if not confirmation:
        return []

    def list_of(key: str) -> list[Any]:
        value = confirmation.get(key)
        return list(value) if isinstance(value, list) else []

    deterministic = list_of("acceptedDeterministicWarnings")
    review = list_of("acceptedReviewWarnings")
    accepted_count = len(deterministic) + len(review)
    lines: list[str] = [
        f"> 确认记录：{confirmation.get('localUserLabel') or '本机用户'} · {format_evidence_time(confirmation.get('confirmedAt'))}",
        f"> 确认内容指纹：{str(confirmation.get('digest') or '')[:16]}…",
    ]
    if confirmation.get("reviewDigest"):
        lines.append(
            f"> 语义审查：{confirmation.get('reviewModel') or '未知模型'} · "
            f"{format_evidence_time(confirmation.get('reviewReviewedAt'))} · "
            f"审查指纹 {str(confirmation.get('reviewDigest'))[:16]}…"
        )
    if accepted_count:
        ids = [str(item.get("id", "")) for item in deterministic + review if isinstance(item, Mapping)]
        suffix = f"（{'、'.join(ids[:8])}{' 等' if accepted_count > 8 else ''}）"
    else:
        suffix = ""
    lines.append(f"> 已接受提示：{accepted_count} 项{suffix}")
    return lines


def build_export_content(
    db: sqlite3.Connection,
    project_id: str,
    version_id: str,
    kind: str,
    screenshots: Any = None,
    status_override: str | None = None,
    workspace_path: str | os.PathLike[str] | None = None,
    now: Any = None,
) -> ExportDocumentContent:
    """Compose the canonical export document from persisted workbench data.

    The signature extends the TS ``buildExportContent(db, projectId, versionId,
    kind, screenshots = [], statusOverride?)`` with ``workspace_path`` and
    ``now``.  See the module docstring for the ``screenshots=None`` behaviour.
    """
    project = _get_project_row(db, project_id)
    if project is None:
        raise ValueError("项目不存在")
    version = _get_version_row(db, project_id, version_id)
    if version is None:
        raise ValueError("版本不存在")
    project_name = project["name"]
    unit_name = _get_business_unit_name(db, project_id, version["business_unit_id"])
    version_label = version["label"]
    generated_at = format_export_time(now)
    label = "BRP（版本级业务需求基线）" if kind == "brp" else "PRD（版本级产品需求文档）"
    confirmation = delivery_spec.get_delivery_confirmation_evidence(db, project_id, version_id, kind)
    confirmation_lines = _confirmation_lines(confirmation)

    if screenshots is None:
        if kind == "prd" and workspace_path:
            images = load_prd_screenshot_images(db, project_id, version_id, workspace_path)
        else:
            images = []
    else:
        images = normalize_screenshots(screenshots)

    if kind == "brp":
        brp = _get_brp_row(db, project_id, version_id)
        if brp is None:
            raise ValueError("当前版本还没有 BRP 可导出")
        status = status_override or (brp["status"] or "") or "草稿"
        body = re.sub(r"^#\s+[^\n]*\n+", "", brp["content"] or "", count=1)
        body = _js_trim(body)
        meta_lines = [
            f"> 文档类型：{label}",
            f"> 项目：{project_name} · 业务单元：{unit_name} · 版本：{version_label}",
            f"> 状态：{status} · 导出时间：{generated_at}",
            "> 工作台导出草稿，未经人工审核不得作为对外承诺。"
            if "草稿" in status
            else "> 本文档为工作台人工确认的基线版本，仅代表该版本范围内约定。",
            *confirmation_lines,
        ]
        meta = "\n".join(meta_lines)
        markdown = _with_markdown_toc(f"# {brp['title']}\n\n{meta}\n\n{body}")
        return ExportDocumentContent(
            kind=kind,
            title=brp["title"],
            projectName=project_name,
            unitName=unit_name,
            versionLabel=version_label,
            documentVersion=version_label,
            status=status,
            generatedAt=generated_at,
            markdown=markdown,
            screenshots=images,
            screenshotsMarkdown="",
        )

    prd = _get_prd_row(db, project_id, version_id)
    if prd is None:
        raise ValueError("当前版本还没有 PRD 可导出")
    status = status_override or "草稿"
    sections = _prd_sections_from_row(prd)
    meta_lines = [
        f"> 文档类型：{label}",
        f"> 项目：{project_name} · 业务单元：{unit_name} · 版本：{version_label} · PRD 文档版本：{prd['version']}",
        f"> 状态：{status} · 导出时间：{generated_at}",
        "> 工作台导出草稿，未经人工审核不得作为对外承诺。"
        if "草稿" in status
        else "> 本文档为工作台人工确认的基线版本，仅代表该版本范围内约定。",
        *confirmation_lines,
    ]
    meta = "\n".join(meta_lines)
    sections_markdown = _prd_sections_to_markdown(sections)
    if images:
        image_parts = []
        for index, image in enumerate(images):
            mime = "png" if image.kind == "png" else "jpeg"
            image_parts.append(
                f"### 图 {index + 1} · {image.title}\n\n"
                f"![{image.title}](data:image/{mime};base64,{image.dataBase64})"
            )
        screenshot_markdown = (
            "\n\n## 附录：版本原型截图\n\n" + "\n\n".join(image_parts) + "\n"
        )
    else:
        screenshot_markdown = ""
    markdown = _with_markdown_toc(
        f"# {prd['title']}\n\n{meta}\n\n{sections_markdown}{screenshot_markdown}"
    )
    return ExportDocumentContent(
        kind=kind,
        title=prd["title"],
        projectName=project_name,
        unitName=unit_name,
        versionLabel=version_label,
        documentVersion=prd["version"],
        status=status,
        generatedAt=generated_at,
        markdown=markdown,
        screenshots=images,
        screenshotsMarkdown=screenshot_markdown,
    )


def markdown_for_document(doc: Any) -> str:
    """Return the canonical Markdown stored on an export document."""
    if isinstance(doc, Mapping):
        return str(doc.get("markdown") or "")
    return str(doc.markdown)


# ---------------------------------------------------------------------------
# Printable HTML (port of printHtml / renderExportHtml)
# ---------------------------------------------------------------------------

_HTML_SHELL = r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>
</title>
<style>
@page { size: A4; margin: 18mm 16mm 18mm 16mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { font-family: "Microsoft YaHei", "Noto Sans SC", "Segoe UI", sans-serif; color: #213c50; font-size: 10.5pt; line-height: 1.75; }
.cover { height: 255mm; display: flex; flex-direction: column; justify-content: center; text-align: center; page-break-after: always; }
.cover-kind { color: #0b7285; font-size: 12pt; font-weight: 700; letter-spacing: 2px; }
.cover-title { margin: 14mm 0 7mm; color: #102a43; font-size: 30pt; line-height: 1.45; font-weight: 800; }
.cover-sub { color: #627b8e; font-size: 13pt; }
.cover-meta { width: 76%; margin: 15mm auto 0; border-collapse: collapse; text-align: left; font-size: 10.5pt; }
.cover-meta td { padding: 3mm 4mm; border: 1px solid #d7e4eb; }
.cover-meta td:first-child { width: 28%; background: #f0f6f8; color: #36566c; font-weight: 700; }
.cover-status { margin-top: 10mm; color: #a7612b; font-size: 9.5pt; }
.toc-page { page-break-after: always; padding-top: 4mm; }
.toc-title { font-size: 22pt; color: #102a43; text-align: center; margin: 0 0 9mm; }
.toc-list { display: flex; flex-direction: column; gap: 2.4mm; }
.toc-item { color: #28536b; text-decoration: none; line-height: 1.55; }
.toc-item.level-2 { padding-left: 5mm; }
.toc-item.level-3 { padding-left: 10mm; color: #4e7187; font-size: 9.5pt; }
.toc-item.level-4 { padding-left: 15mm; color: #617e91; font-size: 9pt; }
main h1 { font-size: 21pt; color: #102a43; margin: 0 0 6mm; line-height: 1.4; }
main h2 { break-after: avoid; font-size: 15pt; color: #173d57; margin: 8mm 0 3mm; padding-bottom: 1.7mm; border-bottom: 1px solid #cfe0e8; }
main h3 { break-after: avoid; font-size: 12.5pt; color: #174f62; margin: 6mm 0 2mm; }
main h4 { break-after: avoid; font-size: 11pt; color: #294c63; margin: 4mm 0 1.5mm; }
main p { margin: 1.4mm 0 2.5mm; }
main ul, main ol { margin: 1.5mm 0 3mm; padding-left: 7mm; }
main li { margin: 0.8mm 0; }
main code { font-family: "Cascadia Code", Consolas, monospace; font-size: 9pt; padding: 0.3mm 1mm; border-radius: 2px; background: #eff4f7; color: #24516a; }
main pre { break-inside: avoid; padding: 3mm 4mm; border-radius: 2mm; background: #f3f6f8; white-space: pre-wrap; word-break: break-word; font-size: 8.7pt; }
main pre code { padding: 0; background: transparent; }
main blockquote { margin: 2mm 0 3.5mm; padding: 2mm 4mm; border-left: 2.5pt solid #8abcc5; background: #f5fafb; color: #557387; }
main table { width: 100%; border-collapse: collapse; margin: 2.5mm 0 4.5mm; font-size: 9.3pt; line-height: 1.55; break-inside: auto; }
main tr { break-inside: avoid; }
main th, main td { border: 1px solid #cfdde6; padding: 2.1mm 2.2mm; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
main th { background: #e8f4f5; color: #244b62; font-weight: 700; }
main hr { border: 0; border-top: 1px solid #d8e3ea; margin: 5mm 0; }
main img { max-width: 100%; }
.screenshot-appendix { break-before: page; }
.screenshot-appendix h1 { font-size: 21pt; color: #102a43; margin-bottom: 5mm; }
.screenshot-appendix figure { margin: 0 0 8mm; break-inside: avoid; text-align: center; }
.screenshot-appendix img { max-width: 100%; max-height: 115mm; border: 1px solid #d7e4eb; border-radius: 2mm; }
.screenshot-appendix figcaption { margin-top: 2mm; color: #627d90; font-size: 9.3pt; }
.hint { margin-top: 6mm; color: #91a2b0; font-size: 8.5pt; text-align: center; }
</style></head><body>
<section class="cover"><div class="cover-kind">@@COVER_KIND@@</div><div class="cover-title">@@TITLE@@</div><div class="cover-sub">AI 工作台 · @@PROJECT@@ · @@VERSION_LABEL@@</div><table class="cover-meta"><tr><td>项目</td><td>@@PROJECT@@</td></tr><tr><td>业务单元</td><td>@@UNIT@@</td></tr><tr><td>业务版本</td><td>@@VERSION_LABEL@@</td></tr><tr><td>文档版本</td><td>@@DOC_VERSION@@</td></tr><tr><td>导出时间</td><td>@@GENERATED@@</td></tr><tr><td>状态</td><td>@@STATUS_ESC@@</td></tr></table><div class="cover-status">@@COVER_STATUS@@</div></section>
<section class="toc-page"><h1 class="toc-title">目录</h1><nav class="toc-list">@@TOC@@</nav></section>
<main>@@BODY@@@@IMAGES@@</main>
<div class="hint">@@HINT@@</div>
</body></html>"""

# The template above is intentionally written with @@TOKEN@@ placeholders; the
# real TS template starts the title directly after ``<title>`` with no newline.
_HTML_SHELL = _HTML_SHELL.replace("<title>\n</title>", "<title>@@TITLE@@</title>")


def _doc_attr(doc: Any, key: str, default: Any = "") -> Any:
    if isinstance(doc, Mapping):
        return doc.get(key, default)
    return getattr(doc, key, default)


def _coerce_doc_screenshots(doc: Any) -> list[ExportImage]:
    raw = _doc_attr(doc, "screenshots", []) or []
    if all(isinstance(image, ExportImage) for image in raw):
        return list(raw)
    return normalize_screenshots(raw)


def _inject_heading_ids(parsed_body: str, heading_ids: Sequence[Mapping[str, Any]]) -> str:
    index = 0

    def replace(match: re.Match[str]) -> str:
        nonlocal index
        level, attrs, inner = match.group(1), match.group(2), match.group(3)
        heading = heading_ids[index] if index < len(heading_ids) else None
        index += 1
        if heading is None:
            return match.group(0)
        return (
            f"<h{level}{attrs} id=\"{_xml_escape(str(heading['id']))}\">"
            f"{inner}</h{level}>"
        )

    return _INLINE_HEADING_RE.sub(replace, parsed_body)


def render_export_html(doc: Any) -> str:
    """Port of TS ``renderExportHtml`` (a.k.a. ``printHtml``)."""
    title = str(_doc_attr(doc, "title", ""))
    kind = _doc_attr(doc, "kind", "prd")
    project_name = str(_doc_attr(doc, "projectName", ""))
    unit_name = str(_doc_attr(doc, "unitName", ""))
    version_label = str(_doc_attr(doc, "versionLabel", ""))
    document_version = str(_doc_attr(doc, "documentVersion", ""))
    generated_at = str(_doc_attr(doc, "generatedAt", ""))
    status = str(_doc_attr(doc, "status", "") or "")
    markdown = str(_doc_attr(doc, "markdown", "") or "")
    screenshots = _coerce_doc_screenshots(doc)
    screenshots_markdown = str(_doc_attr(doc, "screenshotsMarkdown", "") or "")

    if screenshots:
        figures = []
        for index, image in enumerate(screenshots):
            mime = "png" if image.kind == "png" else "jpeg"
            title_attr = _xml_escape(image.title)
            figures.append(
                f'<figure><img src="data:image/{mime};base64,{image.dataBase64}" '
                f'alt="{title_attr}" /><figcaption>图 {index + 1} · {title_attr}</figcaption></figure>'
            )
        images_html = (
            '<section class="screenshot-appendix"><h1>附录：版本原型截图</h1>'
            + "".join(figures)
            + "</section>"
        )
    else:
        images_html = ""

    body_markdown = markdown.replace(screenshots_markdown, "", 1)
    parsed_body = parse_markdown_html(body_markdown)
    heading_ids = extract_markdown_headings(body_markdown, "doc-", 4)
    with_ids = _inject_heading_ids(parsed_body, heading_ids)
    toc = "".join(
        f'<a class="toc-item level-{heading["level"]}" '
        f'href="#{_xml_escape(str(heading["id"]))}">{_xml_escape(str(heading["text"]))}</a>'
        for heading in heading_ids
    )
    cover_kind = (
        "BRP · BUSINESS REQUIREMENT PROPOSAL"
        if kind == "brp"
        else "PRD · PRODUCT REQUIREMENT DOCUMENT"
    )
    cover_status = (
        "草稿 · 仅供评审，不构成正式承诺" if "草稿" in status else _xml_escape(status)
    )
    hint = (
        "本文件由 AI 工作台依据当前版本上下文导出的草稿，未经人工审核不得对外发布。"
        if "草稿" in status
        else f"本文件为 AI 工作台人工确认的基线版本（{_xml_escape(status)}）。"
    )
    replacements = {
        "@@TITLE@@": _xml_escape(title),
        "@@COVER_KIND@@": _xml_escape(cover_kind),
        "@@PROJECT@@": _xml_escape(project_name),
        "@@VERSION_LABEL@@": _xml_escape(version_label),
        "@@UNIT@@": _xml_escape(unit_name),
        "@@DOC_VERSION@@": _xml_escape(document_version),
        "@@GENERATED@@": _xml_escape(generated_at),
        "@@STATUS_ESC@@": _xml_escape(status or "草稿"),
        "@@COVER_STATUS@@": cover_status,
        "@@TOC@@": toc,
        "@@BODY@@": with_ids,
        "@@IMAGES@@": images_html,
        "@@HINT@@": hint,
    }
    html = _HTML_SHELL
    for token, value in replacements.items():
        html = html.replace(token, value)
    return html
