"""Focused tests for the standalone Python delivery template port.

Run from this directory with ``python -m unittest test_delivery_templates``.
The schema below is copied from the relevant tables in
``apps/desktop/src/main/db.ts`` (settings, projects, versions, documents and
prd_documents).
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import sqlite3
import tempfile
import time
import unittest
import zipfile

import delivery_templates as dt


SCHEMA = """
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  short_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  stage TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  color TEXT NOT NULL,
  current_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  business_unit_id TEXT NOT NULL,
  label TEXT NOT NULL,
  date TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  prototype_html TEXT NOT NULL DEFAULT '',
  prototype_meta_json TEXT NOT NULL DEFAULT '{}',
  prototype_generated_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  size TEXT NOT NULL,
  content TEXT NOT NULL,
  folder_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  file_path TEXT,
  mime_type TEXT,
  business_unit_id TEXT,
  version_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE prd_documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  title TEXT NOT NULL,
  version TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sections_json TEXT NOT NULL,
  screenshots_json TEXT,
  created_at TEXT NOT NULL
);
"""

SAMPLE_MARKDOWN = "\n".join(
    [
        "# 自定义 PRD",
        "",
        "## 1. 项目背景与目标",
        "",
        "...",
        "",
        "## 2. 范围与角色",
        "",
        "...",
        "",
        "## 3. 功能与规则",
        "",
        "...",
        "",
        "| 字段 | 类型 |",
        "| --- | --- |",
        "| 名称 | 文本 |",
        "",
        "## 4. 验收与待决",
        "",
        "...",
        "",
    ]
)

BRP_TEMPLATE_MARKDOWN = "\n".join(
    [
        "# 团队 BRP 模板",
        "",
        "## 1. 背景与目标",
        "",
        "...",
        "",
        "## 2. 功能规则",
        "",
        "...",
        "",
    ]
)

TEMPLATE_KEYS = [
    "id",
    "projectId",
    "kind",
    "name",
    "version",
    "status",
    "sourceFileName",
    "sourceFormat",
    "sections",
    "tableHeaders",
    "terminology",
    "styleRefPath",
    "createdAt",
    "updatedAt",
    "optimization",
]


def _b64(data: bytes | str) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return base64.b64encode(data).decode("ascii")


def _xml_escape(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def _make_docx() -> bytes:
    """Build a tiny real .docx archive with Word-style headings and a table."""
    namespace = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    style_ids = ["Heading1", "CustomH2", "Heading2"]
    paragraphs = [
        ("Heading1", "某项目 PRD"),
        ("CustomH2", "1. 项目背景与目标"),
        ("Heading2", "2. 功能与规则"),
        (None, "涉及 RBAC 与 SLA 术语，仅用于识别结构。"),
    ]
    paragraph_xml = []
    for style_id, text in paragraphs:
        properties = (
            f'<w:pPr><w:pStyle w:val="{style_id}"/></w:pPr>' if style_id else ""
        )
        paragraph_xml.append(
            f"<w:p>{properties}<w:r><w:t>{_xml_escape(text)}</w:t></w:r></w:p>"
        )

    def row(cells: list[str]) -> str:
        return (
            "<w:tr>"
            + "".join(
                f"<w:tc><w:tcPr><w:tcW w:w=\"1000\" w:type=\"dxa\"/></w:tcPr>"
                f"<w:p><w:r><w:t>{_xml_escape(cell)}</w:t></w:r></w:p></w:tc>"
                for cell in cells
            )
            + "</w:tr>"
        )

    table_xml = (
        "<w:tbl>"
        + row(["字段", "类型"])
        + row(["客户名称", "文本"])
        + "</w:tbl>"
    )
    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f"<w:document {namespace}><w:body>"
        + "".join(paragraph_xml)
        + table_xml
        + "<w:sectPr/></w:body></w:document>"
    )
    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f"<w:styles {namespace}>"
        '<w:style w:type="paragraph" w:styleId="Heading1">'
        '<w:name w:val="heading 1"/></w:style>'
        '<w:style w:type="paragraph" w:styleId="CustomH2">'
        '<w:name w:val="heading 2"/></w:style>'
        '<w:style w:type="paragraph" w:styleId="Normal">'
        '<w:name w:val="Normal"/></w:style>'
        "</w:styles>"
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="xml" ContentType="application/xml"/>'
            "</Types>",
        )
        archive.writestr("word/document.xml", document_xml)
        archive.writestr("word/styles.xml", styles_xml)
    return buffer.getvalue()


class DeliveryTemplateTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory(prefix="ai-workbench-template-")
        self.addCleanup(temporary.cleanup)
        self.root = temporary.name
        os.makedirs(os.path.join(self.root, ".workbench"), exist_ok=True)
        self.db_path = os.path.join(self.root, ".workbench", "workbench.db")
        self.db = sqlite3.connect(self.db_path)
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.db.execute(
            "INSERT INTO projects (id, name, short_name, summary, stage, progress, color, "
            "current_version_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (
                "p1",
                "个人格式试点",
                "试点",
                "模板测试项目",
                "启动",
                0,
                "#0b7285",
                "v1",
                "2026-01-01T00:00:00.000Z",
                "2026-01-01T00:00:00.000Z",
            ),
        )
        self.db.execute(
            "INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, "
            "status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            (
                "v1",
                "p1",
                "bu1",
                "v0.1",
                "刚刚",
                "初始版本",
                "规划",
                "2026-01-01T00:00:00.000Z",
                "2026-01-01T00:00:00.000Z",
            ),
        )
        self.db.execute(
            "INSERT INTO settings (key, value) VALUES ('current_project_id', 'p1')"
        )
        self.db.commit()

    # -- helpers ---------------------------------------------------------

    def _import(
        self,
        text: str,
        *,
        kind: str = "prd",
        filename: str = "我的PRD模板.md",
        project_id: str = "p1",
    ) -> dict:
        return dt.import_delivery_template(
            self.db,
            self.root,
            project_id,
            {"kind": kind, "fileName": filename, "base64": _b64(text)},
        )

    def _assert_error(self, expected: str, function, *args, **kwargs) -> None:
        with self.assertRaises(ValueError) as context:
            function(*args, **kwargs)
        self.assertEqual(str(context.exception), expected)

    def _insert_prd(self, version_id: str, titles: list[str]) -> None:
        self.db.execute(
            "DELETE FROM prd_documents WHERE project_id = ? AND version_id = ?",
            ("p1", version_id),
        )
        sections = [
            {"id": f"s{index + 1}", "title": title, "body": f"第 {index + 1} 节正文。"}
            for index, title in enumerate(titles)
        ]
        self.db.execute(
            "INSERT INTO prd_documents (id, project_id, version_id, title, version, "
            "updated_at, sections_json, created_at) VALUES (?,?,?,?,?,?,?,?)",
            (
                f"prd-{version_id}",
                "p1",
                version_id,
                "自定义 PRD",
                "v1.0",
                "刚刚",
                json.dumps(sections, ensure_ascii=False),
                "2026-01-01T00:00:00.000Z",
            ),
        )
        self.db.commit()

    def _insert_brp(self, version_id: str, content: str) -> None:
        self.db.execute(
            "DELETE FROM documents WHERE project_id = ? AND type = 'BRP' AND version_id = ?",
            ("p1", version_id),
        )
        self.db.execute(
            "INSERT INTO documents (id, project_id, title, type, status, updated_at, size, "
            "content, created_at, version_id) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (
                f"doc-brp-{version_id}",
                "p1",
                "版本 v0.1 BRP",
                "BRP",
                "草稿",
                "刚刚",
                "1.0 KB",
                content,
                "2026-01-01T00:00:00.000Z",
                version_id,
            ),
        )
        self.db.commit()

    def _insert_version(self, version_id: str, label: str) -> None:
        self.db.execute(
            "INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, "
            "status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            (
                version_id,
                "p1",
                "bu1",
                label,
                "刚刚",
                "测试版本",
                "规划",
                "2026-01-01T00:00:00.000Z",
                "2026-01-01T00:00:00.000Z",
            ),
        )
        self.db.commit()

    def _persisted_templates(self) -> list[dict]:
        other = sqlite3.connect(self.db_path)
        try:
            row = other.execute(
                "SELECT value FROM settings WHERE key = ?", ("delivery_templates:p1",)
            ).fetchone()
        finally:
            other.close()
        self.assertIsNotNone(row)
        return json.loads(row[0])

    # -- pure parsing ----------------------------------------------------

    def test_parse_markdown_structure_matches_ts_contract(self) -> None:
        structure = dt.parse_markdown_template_structure(
            "\n".join(
                [
                    "# 某项目 PRD",
                    "",
                    "## 1. 项目背景与目标",
                    "正文包含特定客户和业务金额，不应当被当作结构规则。",
                    "## 2. 范围与角色",
                    "## 3. 功能与规则",
                    "| 字段 | 类型 | 校验 |",
                    "| --- | --- | --- |",
                    "| 客户名称 | 文本 | 必填 |",
                    "## 4. 验收与 TBD",
                    "涉及 RBAC、SLA 等术语。",
                ]
            )
        )
        self.assertEqual(
            [section["normalized"] for section in structure["sections"]],
            ["项目背景与目标", "范围与角色", "功能与规则", "验收与tbd"],
        )
        self.assertEqual(
            [section["title"] for section in structure["sections"]],
            ["1. 项目背景与目标", "2. 范围与角色", "3. 功能与规则", "4. 验收与 TBD"],
        )
        self.assertEqual(
            [section["level"] for section in structure["sections"]], [2, 2, 2, 2]
        )
        self.assertEqual(
            [section["required"] for section in structure["sections"]],
            [False, False, True, True],
        )
        self.assertEqual(structure["tableHeaders"][0], ["字段", "类型", "校验"])
        self.assertIn("RBAC", structure["terminology"])
        self.assertIn("SLA", structure["terminology"])
        self.assertIn("TBD", structure["terminology"])
        self.assertNotIn("客户名称", json.dumps(structure, ensure_ascii=False))
        self.assertEqual(list(structure), ["sections", "tableHeaders", "terminology"])

        self.assertEqual(dt.normalize_template_heading(" 1.2 项目 背景：目标! "), "项目背景目标")
        self.assertEqual(dt.normalize_template_heading("一、范围与角色"), "范围与角色")
        self.assertEqual(dt.normalize_template_heading("二、验收与 TBD"), "验收与tbd")
        self.assertTrue(dt.is_optional_template_heading("1. 背景与目标"))
        self.assertFalse(dt.is_optional_template_heading("3. 功能与规则"))
        self.assertTrue(dt.is_screenshot_template_section("6. 附录：版本原型截图"))
        self.assertFalse(dt.is_screenshot_template_section("3. 功能与规则"))

    def test_markdown_heading_selection_skips_fences_and_handles_h1_only(self) -> None:
        fenced = "\n".join(
            [
                "# 总标题",
                "## 1. 背景与目标",
                "```markdown",
                "## 不应被识别的示例",
                "```",
                "## 2. 功能与规则",
            ]
        )
        structure = dt.parse_markdown_template_structure(fenced)
        self.assertEqual(
            [section["title"] for section in structure["sections"]],
            ["1. 背景与目标", "2. 功能与规则"],
        )

        h1_only = dt.parse_markdown_template_structure(
            "# 一、范围与角色\n正文\n# 二、功能与规则\n正文\n# 三、项目背景\n"
        )
        self.assertEqual(
            [section["title"] for section in h1_only["sections"]],
            ["一、范围与角色", "二、功能与规则", "三、项目背景"],
        )
        self.assertEqual([section["level"] for section in h1_only["sections"]], [1, 1, 1])
        self.assertEqual(
            [section["required"] for section in h1_only["sections"]],
            [False, True, False],
        )

    def test_parse_html_structure(self) -> None:
        html = (
            "<h1>总标题</h1>"
            "<h2>1. 背景与目标</h2>"
            "<h2>2. 功能与规则</h2>"
            "<table><tr><th>字段</th><th>类型</th></tr>"
            "<tr><td>客户名称</td><td>文本</td></tr></table>"
            "<p>涉及 RBAC 与 SLA。</p>"
        )
        structure = dt.parse_html_template_structure(html)
        self.assertEqual(
            [section["title"] for section in structure["sections"]],
            ["1. 背景与目标", "2. 功能与规则"],
        )
        self.assertEqual(structure["tableHeaders"], [["字段", "类型"]])
        self.assertIn("RBAC", structure["terminology"])
        self.assertIn("SLA", structure["terminology"])
        self.assertNotIn("客户名称", json.dumps(structure, ensure_ascii=False))

    # -- import / activate ----------------------------------------------

    def test_import_and_activate_contract(self) -> None:
        initial = dt.list_delivery_template_library(self.db, "p1")
        self.assertEqual(initial["brp"], [])
        self.assertEqual([item["id"] for item in initial["prd"]], [dt.DEFAULT_DELIVERY_TEMPLATE_ID])
        self.assertEqual(initial["prd"][0]["status"], "active")
        template = self._import(SAMPLE_MARKDOWN)
        self.assertEqual(list(template), TEMPLATE_KEYS)
        self.assertRegex(template["id"], r"^doctpl_[0-9a-f-]{36}$")
        self.assertEqual(template["projectId"], "p1")
        self.assertEqual(template["kind"], "prd")
        self.assertEqual(template["name"], "我的PRD模板")
        self.assertEqual(template["version"], 1)
        self.assertEqual(template["status"], "candidate")
        self.assertEqual(template["sourceFileName"], "我的PRD模板.md")
        self.assertEqual(template["sourceFormat"], "md")
        self.assertEqual(template["sections"], dt.parse_markdown_template_structure(SAMPLE_MARKDOWN)["sections"])
        self.assertEqual(len(template["sections"]), 4)
        self.assertEqual(template["tableHeaders"], [["字段", "类型"]])
        self.assertEqual(template["styleRefPath"], f".workbench/delivery-templates/{template['id']}.md")
        self.assertRegex(template["createdAt"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
        self.assertEqual(template["createdAt"], template["updatedAt"])
        self.assertIsNone(template["optimization"])
        saved_path = os.path.join(self.root, template["styleRefPath"])
        self.assertTrue(os.path.isfile(saved_path))
        with open(saved_path, "rb") as handle:
            self.assertEqual(handle.read(), SAMPLE_MARKDOWN.encode("utf-8"))
        self.assertEqual(
            dt.get_active_delivery_template(self.db, "p1", "prd")["id"],
            dt.DEFAULT_DELIVERY_TEMPLATE_ID,
        )
        self.assertEqual(
            dt.list_delivery_template_library(self.db, "p1")["prd"][0]["id"],
            dt.DEFAULT_DELIVERY_TEMPLATE_ID,
        )
        self.assertIn(
            template["id"],
            [item["id"] for item in dt.list_delivery_template_library(self.db, "p1")["prd"]],
        )
        # The write was committed and is visible from a second connection.
        self.assertIn(template["id"], [item["id"] for item in self._persisted_templates()])

        activated = dt.activate_delivery_template(self.db, "p1", template["id"])
        self.assertEqual(activated["status"], "active")
        self.assertGreaterEqual(activated["updatedAt"], activated["createdAt"])
        self.assertEqual(
            dt.get_active_delivery_template(self.db, "p1", "prd")["id"], template["id"]
        )
        library = dt.list_delivery_template_library(self.db, "p1")
        self.assertEqual(len([item for item in library["prd"] if item["status"] == "active"]), 1)
        self.assertEqual(library["prd"][0]["id"], template["id"])
        self.assertEqual(
            next(item for item in library["prd"] if item["id"] == dt.DEFAULT_DELIVERY_TEMPLATE_ID)["status"],
            "archived",
        )

        txt = self._import(BRP_TEMPLATE_MARKDOWN, kind="brp", filename="notes.txt")
        self.assertEqual(txt["kind"], "brp")
        self.assertEqual(txt["name"], "notes")
        self.assertEqual(txt["sourceFormat"], "md")
        self.assertTrue(txt["styleRefPath"].endswith(".md"))
        default_name = self._import(
            SAMPLE_MARKDOWN, kind="brp", filename=" .md"
        )
        self.assertEqual(default_name["name"], "BRP 模板")
        self.assertEqual(txt["status"], "candidate")

    def test_import_validation_messages_and_no_side_effects(self) -> None:
        good = _b64(SAMPLE_MARKDOWN)
        self._assert_error(
            "仅支持导入 BRP 或 PRD 模板",
            dt.import_delivery_template,
            self.db,
            self.root,
            "p1",
            {"kind": "pdf", "fileName": "a.md", "base64": good},
        )
        self._assert_error(
            "项目不存在",
            dt.import_delivery_template,
            self.db,
            self.root,
            "missing",
            {"kind": "prd", "fileName": "a.md", "base64": good},
        )
        self._assert_error(
            "仅支持 .docx、.md / .markdown 格式的模板文档",
            dt.import_delivery_template,
            self.db,
            self.root,
            "p1",
            {"kind": "prd", "fileName": "模板.pdf", "base64": good},
        )
        for empty in ("", None, "!!!!", "===="):
            self._assert_error(
                "模板文档为空",
                dt.import_delivery_template,
                self.db,
                self.root,
                "p1",
                {"kind": "prd", "fileName": "a.md", "base64": empty},
            )
        self._assert_error(
            "未识别到至少两个章节标题。请使用带标题样式（标题 1 / 标题 2）的 Word 文档，"
            "或使用 # / ## Markdown 标题。",
            dt.import_delivery_template,
            self.db,
            self.root,
            "p1",
            {"kind": "prd", "fileName": "a.md", "base64": _b64("# 只有标题\n正文")},
        )
        oversized = _b64(b"x" * (15 * 1024 * 1024 + 1))
        self._assert_error(
            "模板文档过大（上限 15 MB）",
            dt.import_delivery_template,
            self.db,
            self.root,
            "p1",
            {"kind": "prd", "fileName": "a.md", "base64": oversized},
        )
        library = dt.list_delivery_template_library(self.db, "p1")
        self.assertEqual(library["brp"], [])
        self.assertEqual([item["id"] for item in library["prd"]], [dt.DEFAULT_DELIVERY_TEMPLATE_ID])
        template_dir = os.path.join(self.root, ".workbench", "delivery-templates")
        self.assertFalse(os.path.exists(template_dir) and os.listdir(template_dir))

    def test_docx_import_uses_heading_styles_and_first_table_row_only(self) -> None:
        docx_bytes = _make_docx()
        template = dt.import_delivery_template(
            self.db,
            self.root,
            "p1",
            {
                "kind": "prd",
                "fileName": "我的PRD模板.docx",
                "base64": _b64(docx_bytes),
            },
        )
        self.assertEqual(template["name"], "我的PRD模板")
        self.assertEqual(template["sourceFormat"], "docx")
        self.assertEqual(template["sourceFileName"], "我的PRD模板.docx")
        self.assertTrue(template["styleRefPath"].endswith(".docx"))
        with open(os.path.join(self.root, template["styleRefPath"]), "rb") as handle:
            self.assertEqual(handle.read(), docx_bytes)
        self.assertEqual(
            [section["title"] for section in template["sections"]],
            ["1. 项目背景与目标", "2. 功能与规则"],
        )
        self.assertEqual(
            [section["normalized"] for section in template["sections"]],
            ["项目背景与目标", "功能与规则"],
        )
        self.assertEqual(
            [section["level"] for section in template["sections"]], [2, 2]
        )
        self.assertEqual(
            [section["required"] for section in template["sections"]], [False, True]
        )
        self.assertEqual(template["tableHeaders"], [["字段", "类型"]])
        self.assertIn("RBAC", template["terminology"])
        self.assertIn("SLA", template["terminology"])
        self.assertNotIn("客户名称", json.dumps(template, ensure_ascii=False))

    # -- optimization ----------------------------------------------------

    def test_propose_and_accept_optimization_flow(self) -> None:
        template = self._import(SAMPLE_MARKDOWN)
        dt.activate_delivery_template(self.db, "p1", template["id"])
        titles = [section["title"] for section in template["sections"]] + [
            "5. 数据迁移与停用"
        ]
        self._insert_prd("v1", titles)

        proposed = dt.propose_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        optimization = proposed["optimization"]
        self.assertIsNotNone(optimization)
        self.assertEqual(
            list(optimization),
            [
                "id",
                "summary",
                "basis",
                "proposedSections",
                "addedSections",
                "createdAt",
            ],
        )
        self.assertRegex(optimization["id"], r"^opt_[0-9a-f-]{36}$")
        self.assertEqual(
            optimization["summary"],
            "从当前版本 v0.1 的 PRD 中学习到 1 个模板尚未包含的章节，建议加入模板。",
        )
        self.assertEqual(
            optimization["basis"],
            "来源：当前版本 v0.1 的PRD实际保存内容；仅学习章节结构，不复制业务内容。",
        )
        self.assertEqual(optimization["addedSections"], ["5. 数据迁移与停用"])
        self.assertEqual(
            [section["title"] for section in optimization["proposedSections"]], titles
        )
        added = optimization["proposedSections"][-1]
        self.assertEqual(added["normalized"], "数据迁移与停用")
        self.assertEqual(added["level"], 2)
        self.assertFalse(added["required"])
        self.assertEqual(optimization["createdAt"], proposed["updatedAt"])
        self.assertEqual(list(proposed), TEMPLATE_KEYS)

        # The proposal is only a suggestion: the active template is unchanged.
        library = dt.list_delivery_template_library(self.db, "p1")
        self.assertEqual(len(library["prd"]), 2)
        active = library["prd"][0]
        self.assertEqual(active["version"], 1)
        self.assertEqual(active["status"], "active")
        self.assertEqual(len(active["sections"]), 4)
        self.assertEqual(active["optimization"]["id"], optimization["id"])
        old_updated = proposed["updatedAt"]
        time.sleep(0.01)

        next_template = dt.accept_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertEqual(list(next_template), TEMPLATE_KEYS)
        self.assertRegex(next_template["id"], r"^doctpl_[0-9a-f-]{36}$")
        self.assertNotEqual(next_template["id"], template["id"])
        self.assertEqual(next_template["version"], 2)
        self.assertEqual(next_template["status"], "active")
        self.assertEqual(
            [section["title"] for section in next_template["sections"]], titles
        )
        self.assertEqual(next_template["projectId"], "p1")
        self.assertEqual(next_template["kind"], "prd")
        self.assertEqual(next_template["name"], template["name"])
        self.assertEqual(next_template["sourceFileName"], template["sourceFileName"])
        self.assertEqual(next_template["sourceFormat"], "md")
        self.assertEqual(next_template["tableHeaders"], template["tableHeaders"])
        self.assertEqual(next_template["terminology"], template["terminology"])
        self.assertEqual(next_template["styleRefPath"], template["styleRefPath"])
        self.assertIsNone(next_template["optimization"])
        self.assertEqual(next_template["createdAt"], next_template["updatedAt"])
        self.assertGreater(next_template["createdAt"], old_updated)

        library = dt.list_delivery_template_library(self.db, "p1")
        self.assertEqual(
            [item["id"] for item in library["prd"]],
            [next_template["id"], template["id"], dt.DEFAULT_DELIVERY_TEMPLATE_ID],
        )
        self.assertEqual(library["prd"][0]["status"], "active")
        self.assertEqual(library["prd"][1]["status"], "archived")
        self.assertEqual(library["prd"][1]["version"], 1)
        self.assertEqual(len(library["prd"][1]["sections"]), 4)
        self.assertIsNone(library["prd"][1]["optimization"])
        self.assertEqual(library["prd"][1]["updatedAt"], next_template["createdAt"])
        persisted = self._persisted_templates()
        # Stored order matches TS: the old target stays in place, the newly
        # accepted version is appended; list_delivery_template_library() sorts.
        self.assertEqual(
            [(item["id"], item["status"]) for item in persisted],
            [
                (dt.DEFAULT_DELIVERY_TEMPLATE_ID, "archived"),
                (template["id"], "archived"),
                (next_template["id"], "active"),
            ],
        )
        self.assertEqual(len(persisted[0]["sections"]), 4)
        self.assertEqual(len(persisted[1]["sections"]), 4)
        self.assertEqual(len(persisted[2]["sections"]), 5)

    def test_propose_without_extras_and_dismiss_optimization(self) -> None:
        template = self._import(SAMPLE_MARKDOWN)
        dt.activate_delivery_template(self.db, "p1", template["id"])
        self._insert_prd("v1", [section["title"] for section in template["sections"]])
        time.sleep(0.01)
        proposed = dt.propose_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertIsNone(proposed["optimization"])
        self.assertGreater(proposed["updatedAt"], template["updatedAt"])
        library = dt.list_delivery_template_library(self.db, "p1")
        self.assertEqual(len(library["prd"]), 2)
        self.assertEqual(library["prd"][0]["version"], 1)

        self._insert_prd(
            "v1",
            [section["title"] for section in template["sections"]]
            + ["5. 数据迁移与停用"],
        )
        proposed = dt.propose_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertIsNotNone(proposed["optimization"])
        time.sleep(0.01)
        dismissed = dt.dismiss_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertIsNone(dismissed["optimization"])
        self.assertEqual(dismissed["status"], "active")
        self.assertEqual(dismissed["version"], 1)
        self.assertGreater(dismissed["updatedAt"], proposed["updatedAt"])
        library = dt.list_delivery_template_library(self.db, "p1")
        self.assertEqual(len(library["prd"]), 2)
        self.assertIsNone(library["prd"][0]["optimization"])
        self.assertEqual(library["prd"][0]["updatedAt"], dismissed["updatedAt"])

        # Dismissing again without a proposal still succeeds and bumps updatedAt.
        time.sleep(0.01)
        again = dt.dismiss_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertIsNone(again["optimization"])
        self.assertGreater(again["updatedAt"], dismissed["updatedAt"])

    def test_optimization_error_messages(self) -> None:
        template = self._import(SAMPLE_MARKDOWN)
        self._assert_error(
            "只能对当前启用的项目模板提出优化建议",
            dt.propose_delivery_template_optimization,
            self.db,
            "p1",
            template["id"],
        )
        dt.activate_delivery_template(self.db, "p1", template["id"])
        self._assert_error(
            "模板不存在",
            dt.propose_delivery_template_optimization,
            self.db,
            "p1",
            "doctpl_missing",
        )
        self._assert_error(
            "当前项目还没有PRD产物，暂时没有可供学习的修改样本",
            dt.propose_delivery_template_optimization,
            self.db,
            "p1",
            template["id"],
        )
        self._assert_error(
            "没有待确认的模板优化建议",
            dt.accept_delivery_template_optimization,
            self.db,
            "p1",
            template["id"],
        )
        self._assert_error(
            "模板不存在",
            dt.dismiss_delivery_template_optimization,
            self.db,
            "p1",
            "doctpl_missing",
        )
        self._assert_error(
            "模板不存在",
            dt.activate_delivery_template,
            self.db,
            "p1",
            "doctpl_missing",
        )

        brp_template = self._import(
            BRP_TEMPLATE_MARKDOWN, kind="brp", filename="brp.md"
        )
        dt.activate_delivery_template(self.db, "p1", brp_template["id"])
        self._assert_error(
            "当前项目还没有BRP产物，暂时没有可供学习的修改样本",
            dt.propose_delivery_template_optimization,
            self.db,
            "p1",
            brp_template["id"],
        )

    def test_activate_archives_same_kind_and_clears_optimization_on_reactivation(self) -> None:
        first = self._import(SAMPLE_MARKDOWN, filename="first.md")
        dt.activate_delivery_template(self.db, "p1", first["id"])
        self._insert_prd(
            "v1",
            [section["title"] for section in first["sections"]]
            + ["5. 数据迁移与停用"],
        )
        proposed = dt.propose_delivery_template_optimization(
            self.db, "p1", first["id"]
        )
        self.assertIsNotNone(proposed["optimization"])
        time.sleep(0.01)
        second = self._import(SAMPLE_MARKDOWN, filename="second.md")
        dt.activate_delivery_template(self.db, "p1", second["id"])
        library = dt.list_delivery_template_library(self.db, "p1")
        by_id = {item["id"]: item for item in library["prd"]}
        self.assertEqual(by_id[first["id"]]["status"], "archived")
        self.assertIsNotNone(by_id[first["id"]]["optimization"])
        self.assertEqual(by_id[second["id"]]["status"], "active")
        self.assertEqual(
            [item["id"] for item in library["prd"]],
            [second["id"], first["id"], dt.DEFAULT_DELIVERY_TEMPLATE_ID],
        )

        brp = self._import(BRP_TEMPLATE_MARKDOWN, kind="brp", filename="brp.md")
        dt.activate_delivery_template(self.db, "p1", brp["id"])
        time.sleep(0.01)
        reactivated = dt.activate_delivery_template(self.db, "p1", second["id"])
        self.assertEqual(reactivated["status"], "active")
        self.assertGreater(reactivated["updatedAt"], by_id[second["id"]]["updatedAt"])
        self.assertEqual(
            dt.get_active_delivery_template(self.db, "p1", "brp")["id"], brp["id"]
        )

        restored = dt.activate_delivery_template(self.db, "p1", first["id"])
        self.assertEqual(restored["status"], "active")
        self.assertIsNone(restored["optimization"])
        library = dt.list_delivery_template_library(self.db, "p1")
        by_id = {item["id"]: item for item in library["prd"]}
        self.assertEqual(by_id[first["id"]]["status"], "active")
        self.assertEqual(by_id[second["id"]]["status"], "archived")
        self.assertEqual(len([item for item in library["prd"] if item["status"] == "active"]), 1)
        self.assertEqual(len([item for item in library["brp"] if item["status"] == "active"]), 1)
        self.assertEqual(library["brp"][0]["id"], brp["id"])

    # -- BRP -------------------------------------------------------------

    def test_brp_proposal_uses_saved_brp_markdown(self) -> None:
        template = self._import(
            BRP_TEMPLATE_MARKDOWN, kind="brp", filename="团队 BRP 模板.md"
        )
        dt.activate_delivery_template(self.db, "p1", template["id"])
        content = "\n".join(
            [
                "# 版本 v0.1 BRP",
                "",
                "## 1. 背景与目标",
                "背景正文。",
                "## 2. 功能规则",
                "规则正文。",
                "### 2.1 子节",
                "子节正文。",
                "## 3. 数据迁移与停用",
                "迁移正文。",
            ]
        )
        self._insert_brp("v1", content)
        proposed = dt.propose_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        optimization = proposed["optimization"]
        self.assertIsNotNone(optimization)
        self.assertEqual(optimization["addedSections"], ["3. 数据迁移与停用"])
        self.assertEqual(
            optimization["summary"],
            "从当前版本 v0.1 的 BRP 中学习到 1 个模板尚未包含的章节，建议加入模板。",
        )
        self.assertEqual(
            optimization["basis"],
            "来源：当前版本 v0.1 的BRP实际保存内容；仅学习章节结构，不复制业务内容。",
        )
        self.assertEqual(
            [section["title"] for section in optimization["proposedSections"]],
            ["1. 背景与目标", "2. 功能规则", "3. 数据迁移与停用"],
        )
        self.assertEqual(optimization["proposedSections"][-1]["level"], 2)
        self.assertFalse(optimization["proposedSections"][-1]["required"])
        next_template = dt.accept_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertEqual(next_template["kind"], "brp")
        self.assertEqual(next_template["version"], 2)
        self.assertEqual(next_template["status"], "active")
        self.assertEqual(len(next_template["sections"]), 3)

    def test_effective_brp_template_falls_back_to_active_prd_without_screenshots(self) -> None:
        markdown = "\n".join(
            [
                "# 团队通用格式",
                "",
                "## 1. 背景与目标",
                "",
                "可空。",
                "",
                "## 2. 角色、场景与权限",
                "",
                "不一定涉及。",
                "",
                "## 3. 功能需求",
                "",
                "必填内容。",
                "",
                "## 4. 业务规则与异常处理",
                "",
                "必填内容。",
                "",
                "## 5. 验收标准",
                "",
                "必填内容。",
                "",
                "## 6. 附录：版本原型截图",
                "",
                "仅 PRD 使用。",
                "",
            ]
        )
        prd_template = self._import(markdown, filename="通用PRD格式.md")
        dt.activate_delivery_template(self.db, "p1", prd_template["id"])
        self.assertIsNone(dt.get_active_delivery_template(self.db, "p1", "brp"))
        effective = dt.get_effective_brp_template(self.db, "p1")
        self.assertIsNotNone(effective)
        self.assertEqual(effective["kind"], "brp")
        self.assertEqual(effective["id"], f"{prd_template['id']}:as-brp")
        self.assertEqual(effective["name"], f"沿用 PRD 格式 · {prd_template['name']}")
        titles = [section["title"] for section in effective["sections"]]
        self.assertNotIn("6. 附录：版本原型截图", titles)
        self.assertEqual(len(effective["sections"]), 5)
        required_by_fragment = {
            fragment: next(
                section["required"]
                for section in effective["sections"]
                if fragment in section["title"]
            )
            for fragment in ("背景", "角色", "功能需求", "验收")
        }
        self.assertEqual(
            required_by_fragment,
            {"背景": False, "角色": False, "功能需求": True, "验收": True},
        )
        # The stored PRD template is untouched and keeps its screenshot section.
        stored = dt.get_active_delivery_template(self.db, "p1", "prd")
        self.assertEqual(len(stored["sections"]), 6)
        self.assertEqual(stored["id"], prd_template["id"])

        # A real BRP template removes screenshots but keeps its own identity/name.
        brp_markdown = "\n".join(
            [
                "# 实际 BRP",
                "## 1. 业务规则",
                "正文",
                "## 2. 数据查询",
                "正文",
                "## 3. 附录：界面预览",
                "正文",
            ]
        )
        brp_template = self._import(brp_markdown, kind="brp", filename="实际BRP.md")
        dt.activate_delivery_template(self.db, "p1", brp_template["id"])
        effective = dt.get_effective_brp_template(self.db, "p1")
        self.assertEqual(effective["id"], brp_template["id"])
        self.assertEqual(effective["name"], brp_template["name"])
        self.assertEqual(
            [section["title"] for section in effective["sections"]],
            ["1. 业务规则", "2. 数据查询"],
        )

    # -- library read behavior ------------------------------------------

    def test_library_normalization_sorting_and_corrupt_settings(self) -> None:
        def template(
            template_id: str,
            kind: str,
            status: str,
            version: int,
            updated_at: str,
            sections: list[dict],
        ) -> dict:
            return {
                "id": template_id,
                "projectId": "p1",
                "kind": kind,
                "name": template_id,
                "version": version,
                "status": status,
                "sourceFileName": f"{template_id}.md",
                "sourceFormat": "md",
                "sections": sections,
                "tableHeaders": [],
                "terminology": [],
                "styleRefPath": f".workbench/delivery-templates/{template_id}.md",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": updated_at,
                "optimization": None,
                "note": "preserve-unknown-fields",
            }

        sections = [
            {"title": "1. 背景与目标", "normalized": "背景与目标", "level": 2},
            {"title": "2. 功能与规则", "normalized": "功能与规则", "level": 2},
            {
                "title": "3. 背景补充",
                "normalized": "背景补充",
                "level": 2,
                "required": True,
            },
            {
                "title": "4. 功能补充",
                "normalized": "功能补充",
                "level": 2,
                "required": False,
            },
            {
                "title": "5. 其他",
                "normalized": "其他",
                "level": 2,
                "required": None,
            },
        ]
        raw_templates = [
            template("active", "prd", "active", 1, "2026-01-01T00:00:00.000Z", sections),
            template("cand-v1", "prd", "candidate", 1, "2026-01-03T00:00:00.000Z", []),
            template("cand-v2-old", "prd", "candidate", 2, "2026-01-02T00:00:00.000Z", []),
            template("cand-v2-new", "prd", "candidate", 2, "2026-01-04T00:00:00.000Z", []),
            template("archived-v5", "prd", "archived", 5, "2026-01-05T00:00:00.000Z", []),
            template("brp-cand", "brp", "candidate", 1, "2026-01-02T00:00:00.000Z", []),
            template("other-kind", "xlsx", "active", 9, "2026-01-09T00:00:00.000Z", []),
        ]
        raw = json.dumps(raw_templates, ensure_ascii=False)
        self.db.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ("delivery_templates:p1", raw),
        )
        self.db.commit()

        library = dt.list_delivery_template_library(self.db, "p1")
        self.assertEqual(list(library), ["brp", "prd"])
        self.assertEqual(
            [item["id"] for item in library["prd"]],
            ["active", "cand-v2-new", "cand-v2-old", "cand-v1", "archived-v5"],
        )
        self.assertEqual([item["id"] for item in library["brp"]], ["brp-cand"])
        active = library["prd"][0]
        self.assertEqual(active["note"], "preserve-unknown-fields")
        self.assertEqual(
            [section["required"] for section in active["sections"]],
            [False, True, True, False, None],
        )
        self.assertIn("required", active["sections"][0])
        self.assertIn("required", active["sections"][1])
        self.assertEqual(
            dt.list_delivery_templates(self.db, "p1")[0]["sections"][0]["required"], False
        )
        # Reading never rewrites the stored JSON.
        row = self.db.execute(
            "SELECT value FROM settings WHERE key = ?", ("delivery_templates:p1",)
        ).fetchone()
        self.assertEqual(row["value"], raw)

        for corrupt in (
            "{not json",
            '{"brp": []}',
            "[null]",
            '[{"id":"broken","sections":"not-a-list"}]',
            "",
        ):
            self.db.execute(
                "UPDATE settings SET value = ? WHERE key = ?",
                (corrupt, "delivery_templates:p1"),
            )
            self.db.commit()
            self.assertEqual(
                [item["id"] for item in dt.list_delivery_template_library(self.db, "p1")["prd"]],
                [dt.DEFAULT_DELIVERY_TEMPLATE_ID],
            )

    # -- version selection ----------------------------------------------

    def test_optimization_uses_current_version_and_falls_back_naturally(self) -> None:
        template = self._import(SAMPLE_MARKDOWN)
        dt.activate_delivery_template(self.db, "p1", template["id"])
        self._insert_version("v2", "v0.2")
        self._insert_version("v10", "v0.10")
        base_titles = [section["title"] for section in template["sections"]]
        self._insert_prd("v1", base_titles + ["5. 当前版本新增"])
        self._insert_prd("v2", base_titles + ["6. 版本二新增"])
        self._insert_prd("v10", base_titles + ["7. 版本十新增"])

        proposed = dt.propose_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertEqual(proposed["optimization"]["addedSections"], ["5. 当前版本新增"])
        self.assertIn("当前版本 v0.1 的 PRD", proposed["optimization"]["summary"])

        # Without a current version the TS listVersions() puts v0.10 before v0.2
        # (numeric locale ordering) and versions[0] is used by the artifact lookup.
        self.db.execute(
            "UPDATE projects SET current_version_id = NULL WHERE id = 'p1'"
        )
        self.db.commit()
        proposed = dt.propose_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertEqual(proposed["optimization"]["addedSections"], ["7. 版本十新增"])
        self.assertIn("当前版本 v0.10 的 PRD", proposed["optimization"]["summary"])

    def test_artifact_lookup_follows_get_project_current_version_semantics(self) -> None:
        template = self._import(SAMPLE_MARKDOWN)
        dt.activate_delivery_template(self.db, "p1", template["id"])
        self._insert_prd(
            "v1",
            [section["title"] for section in template["sections"]] + ["5. 当前版本新增"],
        )
        # Another (older) project is the workspace's current project. Its
        # currentVersionId is empty, so the artifact lookup falls back to the
        # target project's version flagged isCurrent by listVersions().
        self.db.execute(
            "INSERT INTO projects (id, name, short_name, summary, stage, progress, color, "
            "current_version_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (
                "p0",
                "更早的项目",
                "旧项目",
                "旧摘要",
                "启动",
                0,
                "#000000",
                None,
                "2025-01-01T00:00:00.000Z",
                "2025-01-01T00:00:00.000Z",
            ),
        )
        self.db.execute(
            "UPDATE settings SET value = 'p0' WHERE key = 'current_project_id'"
        )
        self.db.commit()
        proposed = dt.propose_delivery_template_optimization(
            self.db, "p1", template["id"]
        )
        self.assertEqual(proposed["optimization"]["addedSections"], ["5. 当前版本新增"])


if __name__ == "__main__":
    unittest.main()
