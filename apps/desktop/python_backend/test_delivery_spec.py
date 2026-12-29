"""Focused tests for the standalone delivery_spec port.

Run from apps/desktop/python_backend:
    .venv/Scripts/python.exe -m unittest test_delivery_spec -v
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

try:  # package import (python -m unittest apps.desktop.python_backend.test_delivery_spec)
    from .delivery_default_template import build_default_delivery_template
    from .delivery_spec import (
        build_brp_messages,
        build_generation_context,
        build_local_brp_draft,
        build_local_prd_draft,
        build_prd_messages,
        build_semantic_review_messages,
        clean_plain_text,
        confirm_delivery_artifact,
        delivery_artifact_digest,
        delivery_model_summary,
        empty_delivery_review,
        extract_markdown_headings,
        get_active_delivery_template,
        get_delivery_confirmation_evidence,
        get_delivery_overview,
        get_effective_brp_template,
        list_delivery_templates,
        normalize_template_heading,
        parse_brp_structured_sections,
        parse_model_prd,
        parse_semantic_review_result,
        preflight_brp_draft,
        preflight_prd_draft,
        read_semantic_review,
        requirements_for_version,
        save_semantic_review,
        slugify_heading,
        strip_markdown_inline,
        strip_model_markdown_fence,
        structured_fields_from_markdown,
        summarize_issues,
        validate_brp,
        validate_prd,
        validate_prototype,
        validate_source_references,
    )
except ImportError:  # top-level import when cwd is python_backend
    from delivery_default_template import build_default_delivery_template
    from delivery_spec import (
        build_brp_messages,
        build_generation_context,
        build_local_brp_draft,
        build_local_prd_draft,
        build_prd_messages,
        build_semantic_review_messages,
        clean_plain_text,
        confirm_delivery_artifact,
        delivery_artifact_digest,
        delivery_model_summary,
        empty_delivery_review,
        extract_markdown_headings,
        get_active_delivery_template,
        get_delivery_confirmation_evidence,
        get_delivery_overview,
        get_effective_brp_template,
        list_delivery_templates,
        normalize_template_heading,
        parse_brp_structured_sections,
        parse_model_prd,
        parse_semantic_review_result,
        preflight_brp_draft,
        preflight_prd_draft,
        read_semantic_review,
        requirements_for_version,
        save_semantic_review,
        slugify_heading,
        strip_markdown_inline,
        strip_model_markdown_fence,
        structured_fields_from_markdown,
        summarize_issues,
        validate_brp,
        validate_prd,
        validate_prototype,
        validate_source_references,
    )


SCHEMA = """
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, short_name TEXT NOT NULL, summary TEXT NOT NULL,
  stage TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0, color TEXT NOT NULL,
  current_version_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE business_units (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  owner TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE versions (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, business_unit_id TEXT NOT NULL, label TEXT NOT NULL,
  date TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL,
  release_status TEXT NOT NULL DEFAULT '未上线',
  prototype_html TEXT NOT NULL DEFAULT '', prototype_meta_json TEXT NOT NULL DEFAULT '{}',
  prototype_generated_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE requirements (
  id TEXT PRIMARY KEY, requirement_no TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL,
  title TEXT NOT NULL, summary TEXT NOT NULL, version_label TEXT NOT NULL, priority TEXT NOT NULL,
  refine_status TEXT NOT NULL, delivery_status TEXT NOT NULL, version_id TEXT, business_unit_id TEXT,
  design_status TEXT, design_flow TEXT NOT NULL DEFAULT '', design_note TEXT NOT NULL DEFAULT '',
  design_logic TEXT NOT NULL DEFAULT '', design_impacts_json TEXT NOT NULL DEFAULT '[]',
  design_flows_json TEXT NOT NULL DEFAULT '[]', prototype_draft TEXT NOT NULL DEFAULT '',
  prototype_pages_json TEXT NOT NULL DEFAULT '[]', prototype_html TEXT NOT NULL DEFAULT '',
  prototype_generated_at TEXT NOT NULL DEFAULT '', prototype_meta_json TEXT NOT NULL DEFAULT '{}',
  effort_hours REAL NOT NULL DEFAULT 0, actual_hours REAL NOT NULL DEFAULT 0,
  due_date TEXT NOT NULL DEFAULT '', delivery_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE requirement_points (
  id TEXT PRIMARY KEY, requirement_id TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL,
  status TEXT NOT NULL, position INTEGER NOT NULL, version_id TEXT,
  version_history_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
);
CREATE TABLE requirement_documents (
  requirement_id TEXT NOT NULL, document_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (requirement_id, document_id)
);
CREATE TABLE requirement_history (
  id TEXT PRIMARY KEY, requirement_id TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE documents (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, type TEXT NOT NULL,
  status TEXT NOT NULL, updated_at TEXT NOT NULL, size TEXT NOT NULL, content TEXT NOT NULL,
  folder_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, file_path TEXT, mime_type TEXT,
  business_unit_id TEXT, version_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE prd_documents (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, version_id TEXT NOT NULL, title TEXT NOT NULL,
  version TEXT NOT NULL, updated_at TEXT NOT NULL, sections_json TEXT NOT NULL,
  screenshots_json TEXT, created_at TEXT NOT NULL
);
CREATE TABLE risk_items (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, business_unit_id TEXT, version_id TEXT NOT NULL,
  related_version_id TEXT NOT NULL, requirement_id TEXT NOT NULL, related_requirement_id TEXT NOT NULL,
  risk_type TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL,
  suggestion TEXT NOT NULL, status TEXT NOT NULL DEFAULT '待确认', created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE code_repositories (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'local', remote_url TEXT NOT NULL DEFAULT '',
  business_unit_id TEXT, module TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
  index_json TEXT NOT NULL DEFAULT '{}', last_indexed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE code_repository_units (
  repository_id TEXT NOT NULL, business_unit_id TEXT NOT NULL,
  PRIMARY KEY (repository_id, business_unit_id)
);
"""

NOW = "2026-01-01T00:00:00.000Z"
PROJECT_ID = "p1"
UNIT_ID = "bu1"
VERSION_ID = "v1"
REQUIREMENT_ID = "r1"
POINT_1 = "pt1"
POINT_2 = "pt2"
DOC_ID = "d1"


class DeliveryFixture:
    """Temporary SQLite database with a project, version, requirement and points."""

    def __init__(self, path: str = ":memory:"):
        self.conn = sqlite3.connect(path)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.seed()

    def close(self) -> None:
        self.conn.close()

    def seed(self) -> None:
        c = self.conn
        c.execute(
            "INSERT INTO projects (id, name, short_name, summary, stage, progress, color, current_version_id, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (PROJECT_ID, "交付中心试点项目", "交付试点", "把版本需求整理成 BRP、版本原型和带截图的 PRD。", "执行", 40, "#0b7285", VERSION_ID, NOW, NOW),
        )
        c.execute(
            "INSERT INTO business_units (id, project_id, name, description, owner, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (UNIT_ID, PROJECT_ID, "主业务单元", "自动生成", "我", "进行中", NOW),
        )
        c.execute(
            "INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, status, release_status, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (VERSION_ID, PROJECT_ID, UNIT_ID, "v0.1", "今天", "上线前可快速找到批记录并完成受控导出。", "未上线", "未上线", NOW, NOW),
        )
        c.execute(
            "INSERT INTO requirements (id, requirement_no, project_id, title, summary, version_label, priority, refine_status, delivery_status, "
            "version_id, business_unit_id, design_status, design_flow, design_logic, design_impacts_json, design_flows_json, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                REQUIREMENT_ID, "REQ-001", PROJECT_ID, "批记录检索与受控导出",
                "审核前快速找到批记录，导出必须审批并加水印。", "v0.1", "P0", "已完善", "待开发",
                VERSION_ID, UNIT_ID, "已确认", "收到审核通知 → 批记录检索 → 受控导出审批 → 加水印导出",
                "检索只读；导出必须审批，不允许修改批记录原文。",
                json.dumps([{"dimension": "权限", "detail": "质量经理可检索，合规负责人审批导出", "status": "待确认"}], ensure_ascii=False),
                json.dumps(["收到审核通知", "批记录检索", "受控导出审批", "加水印导出"], ensure_ascii=False),
                NOW, NOW,
            ),
        )
        c.executemany(
            "INSERT INTO requirement_points (id, requirement_id, title, detail, status, position, version_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                (POINT_1, REQUIREMENT_ID, "批记录检索", "支持按批号与审核周期筛选并查看命中记录", "已确认", 0, VERSION_ID, NOW),
                (POINT_2, REQUIREMENT_ID, "受控导出", "导出前必须通过审批，文件带水印且保留审计记录", "已确认", 1, VERSION_ID, NOW),
            ],
        )
        c.execute(
            "INSERT INTO documents (id, project_id, title, type, status, updated_at, size, content, enabled, business_unit_id, version_id, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (DOC_ID, PROJECT_ID, "客户审核访谈纪要", "会议", "已启用", NOW, "1 KB", "质量经理反馈：客户审核前需要三个人花两天翻批记录。", 1, UNIT_ID, VERSION_ID, NOW),
        )
        c.execute(
            "INSERT INTO requirement_documents (requirement_id, document_id, created_at) VALUES (?, ?, ?)",
            (REQUIREMENT_ID, DOC_ID, NOW),
        )
        c.execute("INSERT INTO settings (key, value) VALUES (?, ?)", ("current_project_id", PROJECT_ID))
        c.commit()

    # -- write helpers used by the tests (mimic db.ts saveBrp/savePrd/savePrdScreenshots) --
    def save_brp(self, content: str, title: str = "版本 v0.1 BRP") -> None:
        existing = self.conn.execute(
            "SELECT id FROM documents WHERE project_id = ? AND type = 'BRP' AND version_id = ?", (PROJECT_ID, VERSION_ID)
        ).fetchone()
        if existing:
            self.conn.execute("UPDATE documents SET title = ?, content = ?, updated_at = ? WHERE id = ?", (title, content, NOW, existing["id"]))
        else:
            self.conn.execute(
                "INSERT INTO documents (id, project_id, title, type, status, updated_at, size, content, enabled, business_unit_id, version_id, created_at) "
                "VALUES (?, ?, ?, 'BRP', '草稿', ?, ?, ?, 1, ?, ?, ?)",
                ("brp-doc", PROJECT_ID, title, NOW, f"{len(content)} B", content, UNIT_ID, VERSION_ID, NOW),
            )
        self.conn.commit()

    def save_prd(self, draft: dict, screenshots: list | None = None, version: str = "v1.0") -> None:
        existing = self.conn.execute(
            "SELECT id FROM prd_documents WHERE project_id = ? AND version_id = ?", (PROJECT_ID, VERSION_ID)
        ).fetchone()
        sections_json = json.dumps(draft["sections"], ensure_ascii=False)
        shots_json = json.dumps(screenshots or [], ensure_ascii=False)
        if existing:
            self.conn.execute(
                "UPDATE prd_documents SET title = ?, version = ?, updated_at = ?, sections_json = ?, screenshots_json = ? WHERE id = ?",
                (draft["title"], version, NOW, sections_json, shots_json, existing["id"]),
            )
        else:
            self.conn.execute(
                "INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, screenshots_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("prd-v1", PROJECT_ID, VERSION_ID, draft["title"], version, NOW, sections_json, shots_json, NOW),
            )
        self.conn.commit()

    def save_screenshots(self, screenshots: list) -> None:
        self.conn.execute(
            "UPDATE prd_documents SET screenshots_json = ?, updated_at = ? WHERE project_id = ? AND version_id = ?",
            (json.dumps(screenshots, ensure_ascii=False), NOW, PROJECT_ID, VERSION_ID),
        )
        self.conn.commit()

    def save_prototype(self, html: str, screens: list | None = None, screen_models: list | None = None) -> None:
        meta = {"screens": screens if screens is not None else ["批记录检索与受控导出"], "screenModels": screen_models or []}
        self.conn.execute(
            "UPDATE versions SET prototype_html = ?, prototype_meta_json = ?, prototype_generated_at = ? WHERE id = ?",
            (html, json.dumps(meta, ensure_ascii=False), NOW, VERSION_ID),
        )
        self.conn.commit()

    def version(self) -> dict:
        return {"id": VERSION_ID, "label": "v0.1", "businessUnitId": UNIT_ID, "summary": "上线前可快速找到批记录并完成受控导出。"}


SCREENSHOT = {
    "id": "shot-1", "requirementId": REQUIREMENT_ID, "requirementTitle": "批记录检索与受控导出",
    "screenTitle": "批记录检索", "filePath": "files/prd-screenshots/test.jpg", "capturedAt": NOW,
}

MODEL = {"provider": "demo", "model": "demo", "name": "演示模式（本地结构化草稿）", "configured": True}


class PureHelperTests(unittest.TestCase):
    def test_headings_and_inline_markdown(self):
        markdown = "# 版本 PRD\n\n## 1. 目标与范围\n\n### 1.1 目标\n\n### 1.1 目标\n\n```\n## 代码里的标题不是目录\n```"
        headings = extract_markdown_headings(markdown, "doc-")
        self.assertEqual(
            [heading["id"] for heading in headings],
            ["doc-版本-prd", "doc-1-目标与范围", "doc-11-目标", "doc-11-目标-2"],
        )
        self.assertEqual(headings[0], {"id": "doc-版本-prd", "text": "版本 PRD", "level": 1})
        self.assertEqual(extract_markdown_headings("# 标题\n\n#### 四级\n\n##### 五级")[1]["text"], "四级")
        self.assertEqual(len(extract_markdown_headings("#### 四级", "", 4)), 1)
        self.assertEqual(strip_markdown_inline("**加粗** 与 `code` 和 [链接](https://x.test) &amp; ~~旧~~"), "加粗 与 code 和 链接 & 旧")
        self.assertEqual(slugify_heading("1. 目标与范围"), "1-目标与范围")
        self.assertEqual(slugify_heading("!!!"), "section")

    def test_structured_fields_and_brp_sections(self):
        markdown = (
            "# 版本 BRP\n\n## 1. 目标与收益\n目标收益 [来源: REQ:req-1]。\n[TODO: 待确认：收益计量口径]\n\n"
            "## 2. 业务规则与例外\n规则 [来源: DOC:制度说明]。\n"
        )
        sections = parse_brp_structured_sections(markdown)
        self.assertEqual([section["title"] for section in sections], ["1. 目标与收益", "2. 业务规则与例外"])
        self.assertEqual([section["id"] for section in sections], ["brp-s1", "brp-s2"])
        self.assertIn("目标收益 [来源: REQ:req-1]。", sections[0]["body"])
        self.assertEqual(sections[0]["sourceRefs"], ["REQ:req-1"])
        self.assertEqual(sections[0]["requirementPointIds"], [])
        self.assertEqual(sections[0]["openQuestions"], ["[TODO: 待确认：收益计量口径]"])
        fields = structured_fields_from_markdown("规则 [来源: CODE:src/rules.ts] ... [来源：req：R-2] [来源: REQ:req-1]")
        self.assertEqual(fields["sourceRefs"], ["CODE:src/rules.ts", "REQ:R-2", "REQ:req-1"])
        self.assertEqual(fields["requirementPointIds"], [])
        # Headings inside fenced blocks are not BRP sections; CRLF is normalized.
        fenced = parse_brp_structured_sections("## 一\r\n正文\r\n```\r\n## 不是章节\r\n```\r\n## 二\r\n尾\r\n")
        self.assertEqual([section["title"] for section in fenced], ["一", "二"])
        self.assertEqual(fenced[0]["body"], "正文\n```\n## 不是章节\n```")
        self.assertEqual(parse_brp_structured_sections("# 只有一级标题\n正文"), [])
        lines = "\n".join("[待确认] 问" for _ in range(25))
        self.assertEqual(len(structured_fields_from_markdown(lines)["openQuestions"]), 20)
        self.assertEqual(structured_fields_from_markdown("【待确认】问题")["openQuestions"], ["【待确认】问题"])

    def test_template_normalization_and_effective_brp_template(self):
        self.assertEqual(normalize_template_heading("1.2 业务规则与异常处理"), "业务规则与异常处理")
        self.assertEqual(normalize_template_heading("二、 验收标准（必须）"), "验收标准必须")
        self.assertEqual(normalize_template_heading("<b>3. 数据与接口</b>"), "数据与接口")
        fx = DeliveryFixture()
        try:
            templates = [
                {
                    "id": "tpl-prd", "projectId": PROJECT_ID, "kind": "prd", "name": "标准 PRD", "version": 2, "status": "active",
                    "sections": [
                        {"title": "1. 背景与目标", "normalized": normalize_template_heading("1. 背景与目标"), "level": 2},
                        {"title": "5. 功能需求", "normalized": normalize_template_heading("5. 功能需求"), "level": 2},
                        {"title": "6. 业务规则与异常处理", "normalized": normalize_template_heading("6. 业务规则与异常处理"), "level": 2, "required": True},
                        {"title": "界面截图", "normalized": normalize_template_heading("界面截图"), "level": 2, "required": True},
                    ],
                    "tableHeaders": [], "terminology": ["BRP", "验收口径"],
                },
                {"id": "tpl-brp-old", "kind": "brp", "name": "旧 BRP", "version": 1, "status": "archived", "sections": []},
            ]
            fx.conn.execute("INSERT INTO settings (key, value) VALUES (?, ?)", (f"delivery_templates:{PROJECT_ID}", json.dumps(templates, ensure_ascii=False)))
            fx.conn.commit()
            listed = list_delivery_templates(fx.conn, PROJECT_ID)
            self.assertEqual(len(listed), 2)
            self.assertIs(listed[0]["sections"][0]["required"], False)  # optional skeleton heading default
            self.assertIs(listed[0]["sections"][1]["required"], True)
            self.assertIsNone(get_active_delivery_template(fx.conn, PROJECT_ID, "brp"))
            effective = get_effective_brp_template(fx.conn, PROJECT_ID)
            self.assertIsNotNone(effective)
            self.assertEqual(effective["kind"], "brp")
            self.assertEqual(effective["id"], "tpl-prd:as-brp")
            self.assertEqual(effective["name"], "沿用 PRD 格式 · 标准 PRD")
            self.assertEqual([section["title"] for section in effective["sections"]], ["1. 背景与目标", "5. 功能需求", "6. 业务规则与异常处理"])
            # A direct active BRP template wins.
            templates.append({"id": "tpl-brp", "kind": "brp", "name": "直接 BRP", "version": 1, "status": "active", "sections": [
                {"title": "功能需求", "normalized": "功能需求", "level": 2, "required": True},
            ], "tableHeaders": [], "terminology": []})
            fx.conn.execute("UPDATE settings SET value = ? WHERE key = ?", (json.dumps(templates, ensure_ascii=False), f"delivery_templates:{PROJECT_ID}"))
            fx.conn.commit()
            direct = get_effective_brp_template(fx.conn, PROJECT_ID)
            self.assertEqual(direct["id"], "tpl-brp")
            self.assertEqual(get_active_delivery_template(fx.conn, PROJECT_ID, "prd")["id"], "tpl-prd")
        finally:
            fx.close()


class ValidationAndContextTests(unittest.TestCase):
    def setUp(self):
        self.fx = DeliveryFixture()
        self.conn = self.fx.conn

    def tearDown(self):
        self.fx.close()

    def _save_drafts(self) -> tuple[dict, dict]:
        context = build_generation_context(self.conn, PROJECT_ID, VERSION_ID)
        self.fx.save_brp(build_local_brp_draft(context))
        draft = build_local_prd_draft(self.conn, context)
        self.fx.save_prd(draft)
        return context, draft

    def test_generation_context(self):
        context = build_generation_context(self.conn, PROJECT_ID, VERSION_ID)
        self.assertEqual(context["project"]["id"], PROJECT_ID)
        self.assertEqual(context["project"]["currentVersionId"], VERSION_ID)
        self.assertEqual(context["unitName"], "主业务单元")
        self.assertEqual(context["version"]["id"], VERSION_ID)
        self.assertEqual(context["version"]["releaseStatus"], "未上线")
        self.assertTrue(context["version"]["isCurrent"])
        self.assertEqual(len(context["requirements"]), 1)
        requirement = context["requirements"][0]
        self.assertEqual(requirement["requirementNo"], "REQ-001")
        self.assertEqual([point["title"] for point in requirement["points"]], ["批记录检索", "受控导出"])
        self.assertEqual(requirement["points"][0]["versionLabel"], "v0.1")
        self.assertEqual(requirement["designStatus"], "已确认")
        self.assertIn("受控导出审批", requirement["designFlows"])
        self.assertEqual(requirement["designImpacts"], [{"dimension": "权限", "detail": "质量经理可检索，合规负责人审批导出", "status": "待确认"}])
        self.assertEqual(requirement["documentIds"], [DOC_ID])
        self.assertEqual([document["title"] for document in context["documents"]], ["客户审核访谈纪要"])
        self.assertEqual(context["documents"][0]["content"], "质量经理反馈：客户审核前需要三个人花两天翻批记录。")
        existing = context["existingFunctionality"]
        self.assertEqual(existing["indexedRepositories"], 0)
        self.assertEqual(existing["matches"], ["[已有需求] 批记录检索与受控导出（已有需求（已确认））"])
        self.assertTrue(existing["summary"].startswith("尚未配置代码库。\n\n### 既有需求中的原逻辑与规则"))
        self.assertIn("### 既有需求中的原逻辑与规则", existing["summary"])
        self.assertEqual(context["brpExcerpt"], "")
        self.assertEqual(context["prototype"], {"exists": False, "screens": [], "generatedAt": ""})
        json.dumps(context, ensure_ascii=False)  # JSON-serializable
        with self.assertRaises(ValueError):
            build_generation_context(self.conn, "other-project", VERSION_ID)
        with self.assertRaises(ValueError):
            build_generation_context(self.conn, PROJECT_ID, "missing-version")

    def test_indexed_repository_feeds_existing_functionality_and_sources(self):
        index = {
            "fileCount": 3, "framework": "React", "uiLibrary": "Ant Design", "description": "规则模块",
            "components": ["RulesPage", "批记录检索"], "routes": ["/api/rules"], "apis": [], "tables": [], "coreFlows": [],
            "frontendConstraints": [], "readme": "",
        }
        self.conn.execute(
            "INSERT INTO code_repositories (id, project_id, name, path, enabled, business_unit_id, module, index_json, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)",
            ("repo1", PROJECT_ID, "规则代码库", "/tmp/rules", UNIT_ID, "规则", json.dumps(index, ensure_ascii=False), NOW, NOW),
        )
        self.conn.execute("INSERT INTO business_units (id, project_id, name, description, owner, status, created_at) VALUES ('bu2', ?, '其他业务单元', '', '我', '进行中', ?)", (PROJECT_ID, NOW))
        self.conn.execute(
            "INSERT INTO code_repositories (id, project_id, name, path, enabled, index_json, created_at, updated_at) VALUES ('repo2', ?, '别处代码', '/tmp/other', 1, ?, ?, ?)",
            (PROJECT_ID, json.dumps(index, ensure_ascii=False), NOW, NOW),
        )
        self.conn.execute("INSERT INTO code_repository_units (repository_id, business_unit_id) VALUES ('repo2', 'bu2')")
        self.conn.commit()
        context = build_generation_context(self.conn, PROJECT_ID, VERSION_ID)
        existing = context["existingFunctionality"]
        self.assertEqual(existing["indexedRepositories"], 1)
        self.assertTrue(existing["summary"].startswith("### 规则代码库"))
        self.assertIn("技术画像：React · Ant Design · 规则模块", existing["summary"])
        self.assertIn("- 现有页面/组件：RulesPage、批记录检索", existing["summary"])
        self.assertNotIn("别处代码", existing["summary"])
        self.assertIn("[页面/组件] 批记录检索（规则代码库）", existing["matches"])
        overview = get_delivery_overview(self.conn, PROJECT_ID, VERSION_ID, MODEL)
        code_source = next(source for source in overview["sources"] if source["key"] == "code")
        self.assertEqual(code_source, {
            "key": "code", "label": "已索引代码库", "count": 1,
            "detail": "1 个代码库已索引，可对照现有功能与设计基线", "state": "ready",
        })
        self.fx.save_brp("# 标题\n\n## 规则\n\n### 规则代码库\n\n正文")
        valid = validate_source_references(self.conn, PROJECT_ID, self.fx.version(), "[来源: CODE:RulesPage] [来源: CODE:规则代码库] [来源: CODE:nomatch]")
        self.assertEqual([item["id"] for item in valid], ["source-code-nomatch"])

    def test_requirements_for_version_uses_version_id_then_label(self):
        version = self.fx.version()
        self.assertEqual([item["id"] for item in requirements_for_version(self.conn, PROJECT_ID, version)], [REQUIREMENT_ID])
        self.conn.execute("UPDATE requirements SET version_id = NULL WHERE id = ?", (REQUIREMENT_ID,))
        self.conn.commit()
        self.assertEqual([item["id"] for item in requirements_for_version(self.conn, PROJECT_ID, version)], [REQUIREMENT_ID])
        self.conn.execute("UPDATE requirements SET version_label = 'v9.9' WHERE id = ?", (REQUIREMENT_ID,))
        self.conn.commit()
        self.assertEqual(requirements_for_version(self.conn, PROJECT_ID, version), [])

    def test_local_drafts_pass_preflight_and_gates(self):
        context = build_generation_context(self.conn, PROJECT_ID, VERSION_ID)
        brp_draft = build_local_brp_draft(context)
        self.assertTrue(brp_draft.startswith("# 交付中心试点项目 · 版本 v0.1 BRP\n\n> 版本：主业务单元 / v0.1 · 本地结构化草稿（未调用模型）"))
        self.assertIn("[TODO:", brp_draft)
        self.assertIn("[来源: REQ:r1]", brp_draft)
        self.assertIn("## 一、适用范围", brp_draft)
        self.assertIn("## 四、需求实现", brp_draft)
        self.assertIn("### 2. 功能性需求", brp_draft)
        self.assertEqual(preflight_brp_draft(context, brp_draft), [])
        self.fx.save_brp(brp_draft)
        reqs = requirements_for_version(self.conn, PROJECT_ID, self.fx.version())
        brp_issues = validate_brp(self.conn, PROJECT_ID, self.fx.version(), reqs)
        self.assertFalse([item for item in brp_issues if item["severity"] == "block"])
        self.assertIn("brp-todo", [item["id"] for item in brp_issues if item["severity"] == "warn"])
        self.assertEqual(summarize_issues(brp_issues), {"blockers": 0, "warnings": len(brp_issues)})
        self.assertNotIn("brp-no-sources", [item["id"] for item in brp_issues])

        draft = build_local_prd_draft(self.conn, context)
        self.assertEqual(draft["title"], "版本 v0.1 PRD")
        self.assertEqual(draft["version"], "v1.0")
        self.assertEqual([section["title"] for section in draft["sections"]], ["一、适用范围", "二、业务背景", "三、限制条件", "四、需求实现"])
        self.assertEqual(preflight_prd_draft(context, draft), [])
        self.fx.save_prd(draft)
        issues = validate_prd(self.conn, PROJECT_ID, self.fx.version(), reqs)
        ids = [item["id"] for item in issues]
        self.assertIn("prd-no-screenshots", ids)
        self.assertNotIn("prd-missing-brp", ids)
        self.assertTrue(all(item["severity"] == "warn" for item in issues if not item["id"].startswith("prd-no-screenshots")))
        blocks = [item["id"] for item in issues if item["severity"] == "block"]
        self.assertEqual(blocks, ["prd-no-screenshots"])

        self.fx.save_screenshots([SCREENSHOT])
        issues = validate_prd(self.conn, PROJECT_ID, self.fx.version(), reqs)
        self.assertFalse([item for item in issues if item["severity"] == "block"])
        self.assertIn("prd-todo", [item["id"] for item in issues])
        self.assertNotIn("prd-shot-r1", [item["id"] for item in issues])

    def test_prototype_validation_coverage(self):
        version = self.fx.version()
        reqs = requirements_for_version(self.conn, PROJECT_ID, version)
        missing = validate_prototype(self.conn, version, reqs)
        self.assertEqual([item["id"] for item in missing], ["prototype-missing"])
        self.fx.save_prototype("<html><body>interactive-prototype-v2 纯文字</body></html>", ["首页"], [])
        issues = validate_prototype(self.conn, version, reqs)
        self.assertIn("prototype-not-interactive", [item["id"] for item in issues])
        self.assertIn("prototype-req-r1", [item["id"] for item in issues])
        self.assertIn("prototype-point-pt1", [item["id"] for item in issues])
        self.fx.save_prototype("", [])
        self.assertEqual(validate_prototype(self.conn, version, reqs)[0]["id"], "prototype-missing")
        self.fx.save_prototype(
            "<html><div id='x'>interactive-prototype-v2</div><button>检索</button></html>",
            ["批记录检索页面"],
            [{"id": "screen-1", "type": "list", "requirementId": REQUIREMENT_ID, "requirementPointIds": [POINT_1]}],
        )
        issues = validate_prototype(self.conn, version, reqs)
        self.assertEqual([item["id"] for item in issues], ["prototype-point-pt2"])
        self.fx.save_prototype(
            "<html>interactive-prototype-v2 <input></html>",
            ["批记录检索页面"],
            [{"id": "screen-1", "type": "list", "requirementId": REQUIREMENT_ID, "requirementPointIds": [POINT_1, POINT_2]}],
        )
        self.assertEqual(validate_prototype(self.conn, version, reqs), [])

    def test_source_reference_validation(self):
        version = self.fx.version()
        # Without a BRP or indexed code repository, CODE / BRP tokens are warnings.
        bare = validate_source_references(self.conn, PROJECT_ID, version, "[来源: CODE:src/rules.ts] [来源: BRP:版本 v0.1]")
        self.assertEqual([item["severity"] for item in bare], ["warn", "warn"])
        self.conn.execute(
            "INSERT INTO code_repositories (id, project_id, name, path, enabled, index_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
            ("repo1", PROJECT_ID, "规则代码库", "/tmp/rules", json.dumps({"fileCount": 3, "components": ["RulesPage"], "routes": ["/api/rules"], "description": "规则模块"}, ensure_ascii=False), NOW, NOW),
        )
        self.conn.commit()
        self.fx.save_brp("# 标题\n\n## 业务规则与例外\n\n正文")
        markdown = " ".join([
            "[来源: REQ:REQ-001]", "[来源: REQ:r1]", "[来源: REQ:批记录]", "[来源: REQ:不存在]",
            "[来源: DOC:访谈纪要]", "[来源: DOC:不存在的文档]", "[来源: CODE:RulesPage]",
            "[来源: CODE:src/rules.ts]", "[来源: CODE:missing-file]", "[来源: BRP:版本 v0.1]",
            "[来源: BRP:业务规则]", "[来源: BRP:不存在的章节]", "[来源: FOO:任意]",
        ])
        issues = validate_source_references(self.conn, PROJECT_ID, version, markdown)
        by_id = {item["id"]: item for item in issues}
        self.assertEqual(by_id["source-req-不存在"]["severity"], "block")
        self.assertIn("[来源: REQ:不存在]", by_id["source-req-不存在"]["message"])
        self.assertEqual(by_id["source-doc-不存在的文档"]["severity"], "block")
        self.assertEqual(by_id["source-code-src/rules.ts"]["severity"], "warn")
        self.assertEqual(by_id["source-code-missing-file"]["severity"], "warn")
        self.assertEqual(by_id["source-brp-不存在的章节"]["severity"], "warn")
        self.assertEqual(by_id["source-unknown-FOO-任意"]["severity"], "warn")
        self.assertNotIn("source-req-REQ-001", by_id)
        self.assertNotIn("source-req-r1", by_id)
        self.assertNotIn("source-req-批记录", by_id)
        self.assertNotIn("source-doc-访谈纪要", by_id)
        self.assertNotIn("source-code-RulesPage", by_id)
        self.assertNotIn("source-brp-版本 v0.1", by_id)
        self.assertNotIn("source-brp-业务规则", by_id)
        self.assertEqual(by_id["source-req-不存在"]["message"], "来源引用无效：[来源: REQ:不存在] 不属于当前版本需求。")

    def test_validate_brp_reports_structural_problems(self):
        version = self.fx.version()
        reqs = requirements_for_version(self.conn, PROJECT_ID, version)
        self.assertEqual(validate_brp(self.conn, PROJECT_ID, version, reqs), [
            {"id": "brp-missing", "severity": "block", "message": "尚未生成 BRP 草稿。"}
        ])
        self.fx.save_brp("# 版本 BRP\n\n## 背景\n\n太短。\n")
        issues = validate_brp(self.conn, PROJECT_ID, version, reqs)
        ids = [item["id"] for item in issues]
        self.assertIn("brp-too-short", ids)
        self.assertIn("brp-missing-scope", ids)
        self.assertIn("brp-missing-constraints", ids)
        self.assertIn("brp-missing-implementation", ids)
        self.assertIn("brp-req-r1", ids)
        self.assertIn("brp-no-sources", ids)
        self.assertIn("brp-point-pt1", ids)
        # optional section wording is accepted by the default required-section regexes
        valid = [
            "# v0.1 变更 BRP", "", "## 一、适用范围", "",
            "本版本适用于批记录检索与受控导出。", "",
            "## 二、业务背景", "", "审核前需要快速定位批记录并完成受控导出。来源：[来源: REQ:r1]", "",
            "## 三、限制条件", "", "只读检索，导出必须审批；不涉及角色权限、场景与数据接口变更。", "",
            "## 四、需求实现", "",
            "### 2. 功能性需求", "",
            "批记录检索与受控导出：批记录检索按批号查询；受控导出必须审批，结果带水印并留痕；命中记录可查看，受控导出经审批后成功并保留审计。", "",
        ]
        valid_md = "\n".join(valid)
        self.assertGreaterEqual(len("".join(valid_md.split())), 80)
        self.fx.save_brp(valid_md)
        issues = validate_brp(self.conn, PROJECT_ID, version, reqs)
        self.assertFalse([item for item in issues if item["id"].startswith("brp-missing-")])
        # market analysis is a hard block
        self.fx.save_brp(valid_md + "\n市场规模预计 10 亿，TAM 很大。\n")
        issues = validate_brp(self.conn, PROJECT_ID, version, reqs)
        self.assertIn("brp-market", [item["id"] for item in issues if item["severity"] == "block"])

    def test_template_gates_and_effective_brp_template_validation(self):
        version = self.fx.version()
        context = build_generation_context(self.conn, PROJECT_ID, VERSION_ID)
        self.fx.save_brp(build_local_brp_draft(context))
        reqs = requirements_for_version(self.conn, PROJECT_ID, version)
        template = {
            "id": "tpl", "name": "项目格式", "version": 3, "kind": "brp", "status": "active",
            "sections": [
                {"title": "一、适用范围", "normalized": normalize_template_heading("一、适用范围"), "level": 2, "required": True},
                {"title": "二、业务背景", "normalized": normalize_template_heading("二、业务背景"), "level": 2, "required": True},
                {"title": "三、限制条件", "normalized": normalize_template_heading("三、限制条件"), "level": 2, "required": True},
                {"title": "四、需求实现", "normalized": normalize_template_heading("四、需求实现"), "level": 2, "required": True},
                {"title": "5. 截图", "normalized": normalize_template_heading("5. 截图"), "level": 2, "required": True},
                {"title": "6. 可选附录", "normalized": normalize_template_heading("6. 可选附录"), "level": 2, "required": False},
            ],
        }
        issues = validate_brp(self.conn, PROJECT_ID, version, reqs, template=template)
        template_issues = [item for item in issues if item["id"].startswith("brp-template-")]
        self.assertEqual([item["id"] for item in template_issues], ["brp-template-0"])
        self.assertIn("不符合项目模板「项目格式 v3」：缺少章节「5. 截图」", template_issues[0]["message"])
        self.assertFalse([item for item in issues if item["id"].startswith("brp-missing-")])

    def test_initialized_template_validation_warns_on_missing_substructure(self):
        version = self.fx.version()
        context = build_generation_context(self.conn, PROJECT_ID, VERSION_ID)
        self.fx.save_brp(build_local_brp_draft(context))
        template = get_effective_brp_template(self.conn, PROJECT_ID)
        self.assertIsNotNone(template)
        reqs = requirements_for_version(self.conn, PROJECT_ID, version)
        issues = validate_brp(self.conn, PROJECT_ID, version, reqs, template=template)
        self.assertFalse([item for item in issues if item["id"].startswith("brp-template")])

        minimal = "\n".join([
            "# BRP", "", "## 一、适用范围", "", "适用范围说明。", "",
            "## 二、业务背景", "", "背景说明。" * 20, "",
            "## 三、限制条件", "", "限制条件说明。", "",
            "## 四、需求实现", "", "需求实现说明。批记录检索与受控导出；批记录检索；受控导出。[来源: REQ:r1]",
        ])
        self.fx.save_brp(minimal)
        issues = validate_brp(self.conn, PROJECT_ID, version, reqs, template=template)
        format_issues = [item for item in issues if item["id"].startswith("brp-template-format-")]
        self.assertTrue(format_issues)
        self.assertTrue(all(item["severity"] == "warn" for item in format_issues))
        self.assertEqual([], [item["id"] for item in issues if item["id"].startswith("brp-template-0") or item["id"].startswith("brp-template-1") or item["id"].startswith("brp-template-2") or item["id"].startswith("brp-template-3")])

    def test_overview_and_confirmation_lifecycle(self):
        version = self.fx.version()
        reqs = requirements_for_version(self.conn, PROJECT_ID, version)
        empty = get_delivery_overview(self.conn, PROJECT_ID, VERSION_ID, MODEL)
        self.assertEqual(empty["projectId"], PROJECT_ID)
        self.assertEqual(empty["projectName"], "交付中心试点项目")
        self.assertEqual(empty["unitName"], "主业务单元")
        self.assertEqual(empty["versionId"], VERSION_ID)
        self.assertEqual(empty["versionLabel"], "v0.1")
        self.assertEqual(empty["model"], MODEL)
        sources = {source["key"]: source for source in empty["sources"]}
        self.assertEqual([source["key"] for source in empty["sources"]], [
            "version-goal", "requirements", "points", "designs", "documents", "code", "brp", "prototype",
        ])
        self.assertEqual(sources["version-goal"]["state"], "ready")
        self.assertEqual(sources["version-goal"]["count"], 1)
        self.assertEqual(sources["requirements"]["state"], "ready")
        self.assertEqual(sources["requirements"]["count"], 1)
        self.assertEqual(sources["requirements"]["detail"], "P0 · 批记录检索与受控导出")
        self.assertEqual(sources["points"]["state"], "ready")
        self.assertEqual(sources["points"]["count"], 2)
        self.assertEqual(sources["points"]["detail"], "覆盖 1 / 1 条需求")
        self.assertEqual(sources["designs"]["state"], "ready")
        self.assertEqual(sources["designs"]["count"], 1)
        self.assertEqual(sources["documents"]["state"], "ready")
        self.assertEqual(sources["documents"]["detail"], "客户审核访谈纪要")
        self.assertEqual(sources["code"]["state"], "missing")
        self.assertEqual(sources["brp"]["state"], "missing")
        self.assertEqual(sources["prototype"]["state"], "missing")
        artifacts = {artifact["kind"]: artifact for artifact in empty["artifacts"]}
        self.assertEqual(list(artifacts), ["brp", "prototype", "prd"])
        self.assertFalse(artifacts["brp"]["exists"])
        self.assertFalse(artifacts["brp"]["ready"])
        self.assertEqual(artifacts["brp"]["issues"][0]["id"], "brp-missing")
        self.assertEqual(artifacts["prd"]["review"], empty_delivery_review())
        self.assertNotIn("confirmation", artifacts["brp"])
        self.assertFalse(empty["prototypeAnnotationsEnabled"])

        context, _ = self._save_drafts()
        self.fx.save_prototype(
            "<html>interactive-prototype-v2<button>检索</button></html>",
            ["批记录检索页面"],
            [{"id": "screen-1", "type": "list", "requirementId": REQUIREMENT_ID, "requirementPointIds": [POINT_1, POINT_2]}],
        )
        self.fx.save_screenshots([SCREENSHOT])
        self.conn.execute("INSERT INTO settings (key, value) VALUES (?, '1')", (f"prototype_annotations:{PROJECT_ID}",))
        self.conn.execute("INSERT INTO settings (key, value) VALUES (?, '1')", ("unrelated",))
        self.conn.commit()

        overview = get_delivery_overview(self.conn, PROJECT_ID, VERSION_ID, MODEL)
        artifacts = {artifact["kind"]: artifact for artifact in overview["artifacts"]}
        self.assertTrue(overview["prototypeAnnotationsEnabled"])
        for kind in ("brp", "prototype", "prd"):
            self.assertTrue(artifacts[kind]["exists"], kind)
            self.assertTrue(artifacts[kind]["ready"], kind)
            self.assertFalse(artifacts[kind]["confirmed"], kind)
            self.assertFalse(artifacts[kind]["stale"], kind)
            self.assertEqual(artifacts[kind]["confirmedAt"], "")
            self.assertEqual(artifacts[kind]["review"]["status"], "not_run")
        self.assertEqual(artifacts["prd"]["summary"], "文档 v1.0 · 4 个章节 · 1 张截图")
        self.assertEqual(artifacts["prototype"]["summary"], "版本级整体原型 · 1 个页面")
        sources = {source["key"]: source for source in overview["sources"]}
        self.assertTrue(sources["brp"]["detail"].startswith("版本 v0.1 BRP · 更新于 "))
        self.assertTrue(sources["prototype"]["detail"].startswith("1 个页面 · 生成于 "))
        self.assertEqual(sources["prototype"]["count"], 1)
        self.assertEqual(artifacts["brp"]["updatedAt"], NOW)
        self.assertEqual(artifacts["prototype"]["updatedAt"], NOW)

        # Invalid version id falls back to the current version like the TS helper.
        self.assertEqual(get_delivery_overview(self.conn, PROJECT_ID, "missing", MODEL)["versionId"], VERSION_ID)
        with self.assertRaisesRegex(ValueError, "项目上下文不一致"):
            get_delivery_overview(self.conn, "other", VERSION_ID, MODEL)

        # Digest is raw SHA-256 over the artifact payload.
        brp_content = self.conn.execute("SELECT content FROM documents WHERE id = 'brp-doc'").fetchone()["content"]
        self.assertEqual(delivery_artifact_digest(self.conn, PROJECT_ID, VERSION_ID, "brp"), hashlib.sha256(brp_content.encode()).hexdigest())
        prd = self.conn.execute("SELECT * FROM prd_documents WHERE id = 'prd-v1'").fetchone()
        prd_payload = json.dumps({
            "title": prd["title"], "version": prd["version"],
            "sections": json.loads(prd["sections_json"]),
            "screenshots": [f"{SCREENSHOT['id']}:{SCREENSHOT['screenTitle']}:{SCREENSHOT['filePath']}"],
        }, ensure_ascii=False, separators=(",", ":"))
        self.assertEqual(delivery_artifact_digest(self.conn, PROJECT_ID, VERSION_ID, "prd"), hashlib.sha256(prd_payload.encode("utf-8")).hexdigest())
        with self.assertRaisesRegex(ValueError, "版本不存在"):
            delivery_artifact_digest(self.conn, PROJECT_ID, "missing", "brp")

        with self.assertRaisesRegex(ValueError, "人工确认"):
            confirm_delivery_artifact(self.conn, PROJECT_ID, VERSION_ID, "brp")
        confirm_delivery_artifact(self.conn, PROJECT_ID, VERSION_ID, "brp", ["brp-todo"])
        evidence = get_delivery_confirmation_evidence(self.conn, PROJECT_ID, VERSION_ID, "brp")
        self.assertIsNotNone(evidence)
        self.assertEqual(evidence["digest"], delivery_artifact_digest(self.conn, PROJECT_ID, VERSION_ID, "brp"))
        self.assertEqual(evidence["acceptedDeterministicWarnings"], [{"id": "brp-todo", "message": "保留了 2 处待确认信息，确认基线前需人工补齐或明确接受。"}])
        self.assertEqual(evidence["acceptedReviewWarnings"], [])
        self.assertEqual(evidence["localUserLabel"], "")
        self.assertEqual(evidence["reviewModel"], "")
        self.assertTrue(evidence["confirmedAt"].endswith("Z"))
        self.assertIsNone(get_delivery_confirmation_evidence(self.conn, PROJECT_ID, VERSION_ID, "prd"))

        confirmed = {artifact["kind"]: artifact for artifact in get_delivery_overview(self.conn, PROJECT_ID, VERSION_ID, MODEL)["artifacts"]}
        self.assertTrue(confirmed["brp"]["confirmed"])
        self.assertFalse(confirmed["brp"]["stale"])
        self.assertEqual(confirmed["brp"]["confirmedAt"], evidence["confirmedAt"])
        self.assertEqual(confirmed["brp"]["confirmation"], evidence)
        self.assertFalse(confirmed["prd"]["confirmed"])

        # A semantic review warning can also be explicitly accepted and is recorded.
        digest = delivery_artifact_digest(self.conn, PROJECT_ID, VERSION_ID, "brp")
        review_issue = {
            "id": "review-1-missing_rule_path", "ruleId": "missing_rule_path", "severity": "warn", "sectionTitle": "规则",
            "quote": "", "reason": "缺少恢复路径", "suggestion": "补充",
        }
        save_semantic_review(self.conn, PROJECT_ID, VERSION_ID, "brp", digest, "mock-model", [review_issue])
        review = read_semantic_review(self.conn, PROJECT_ID, VERSION_ID, "brp", digest)
        self.assertEqual(review["status"], "issues")
        self.assertEqual(read_semantic_review(self.conn, PROJECT_ID, VERSION_ID, "brp", "other-digest")["status"], "stale")
        confirm_delivery_artifact(
            self.conn, PROJECT_ID, VERSION_ID, "brp", ["brp-todo", review_issue["id"]],
            {"review": review, "localUserLabel": "质量负责人"},
        )
        evidence = get_delivery_confirmation_evidence(self.conn, PROJECT_ID, VERSION_ID, "brp")
        self.assertEqual(evidence["localUserLabel"], "质量负责人")
        self.assertEqual(evidence["reviewModel"], "mock-model")
        self.assertEqual(evidence["reviewDigest"], digest)
        self.assertEqual(evidence["reviewReviewedAt"], review["reviewedAt"])
        self.assertEqual([item["id"] for item in evidence["acceptedReviewWarnings"]], [review_issue["id"]])
        overview_after = {artifact["kind"]: artifact for artifact in get_delivery_overview(self.conn, PROJECT_ID, VERSION_ID, MODEL)["artifacts"]}
        self.assertEqual(overview_after["brp"]["review"]["status"], "issues")
        self.assertEqual(overview_after["brp"]["review"]["warnCount"], 1)

        # Any later content change makes the confirmation visibly stale.
        self.fx.save_brp(brp_content + "\n\n补充一行。")
        changed = {artifact["kind"]: artifact for artifact in get_delivery_overview(self.conn, PROJECT_ID, VERSION_ID, MODEL)["artifacts"]}
        self.assertFalse(changed["brp"]["confirmed"])
        self.assertTrue(changed["brp"]["stale"])
        self.assertEqual(changed["brp"]["confirmedAt"], "")
        self.assertNotIn("confirmation", changed["brp"])
        self.assertEqual(changed["brp"]["review"]["status"], "stale")
        self.assertIsNone(get_delivery_confirmation_evidence(self.conn, PROJECT_ID, VERSION_ID, "brp"))
        self.assertNotEqual(delivery_artifact_digest(self.conn, PROJECT_ID, VERSION_ID, "brp"), digest)

    def test_confirm_rejections(self):
        with self.assertRaisesRegex(ValueError, "尚未生成该产物"):
            confirm_delivery_artifact(self.conn, PROJECT_ID, VERSION_ID, "prd")
        with self.assertRaisesRegex(ValueError, "尚未生成该产物"):
            confirm_delivery_artifact(self.conn, PROJECT_ID, VERSION_ID, "prototype")
        with self.assertRaisesRegex(ValueError, "版本不存在"):
            confirm_delivery_artifact(self.conn, PROJECT_ID, "missing", "brp")
        self.fx.save_brp("# 太短\n")
        with self.assertRaisesRegex(ValueError, "仍有阻断项，不能确认基线"):
            confirm_delivery_artifact(self.conn, PROJECT_ID, VERSION_ID, "brp")
        context = build_generation_context(self.conn, PROJECT_ID, VERSION_ID)
        self.fx.save_brp(build_local_brp_draft(context))
        with self.assertRaisesRegex(ValueError, "仍有 \\d+ 项提示需人工确认接受"):
            confirm_delivery_artifact(self.conn, PROJECT_ID, VERSION_ID, "brp", ["not-the-warning"])
        # Wrong accepted id still rejects; accepting the single warning succeeds.
        with self.assertRaisesRegex(ValueError, "人工确认"):
            confirm_delivery_artifact(self.conn, PROJECT_ID, VERSION_ID, "brp")
        confirm_delivery_artifact(self.conn, PROJECT_ID, VERSION_ID, "brp", ["brp-todo"])
        self.assertIsNotNone(get_delivery_confirmation_evidence(self.conn, PROJECT_ID, VERSION_ID, "brp"))


class MessagesAndParserTests(unittest.TestCase):
    def setUp(self):
        self.fx = DeliveryFixture()
        self.context = build_generation_context(self.fx.conn, PROJECT_ID, VERSION_ID)
        self.template = {
            "id": "tpl", "name": "项目标准 PRD", "version": 2,
            "sections": [
                {"title": "1. 背景与目标", "normalized": "背景与目标", "level": 2, "required": False},
                {"title": "2. 功能需求", "normalized": "功能需求", "level": 2, "required": True},
                {"title": "3. 业务规则与异常处理", "normalized": "业务规则与异常处理", "level": 2, "required": True},
                {"title": "4. 验收标准", "normalized": "验收标准", "level": 2, "required": True},
                {"title": "5. 界面截图", "normalized": "界面截图", "level": 2, "required": True},
            ],
            "terminology": ["BRP", "验收口径"],
        }

    def tearDown(self):
        self.fx.close()

    def test_brp_and_prd_messages(self):
        messages = build_brp_messages(self.context)
        self.assertEqual([message["role"] for message in messages], ["system", "user"])
        self.assertTrue(messages[0]["content"].startswith("你是个人产品工作台的版本变更业务说明负责人。"))
        self.assertNotIn("本项目专用格式", messages[0]["content"])
        payload = json.loads(messages[1]["content"])
        self.assertEqual(list(payload), ["task", "context", "formatTemplate"])
        self.assertEqual(payload["task"], "基于以下版本上下文生成版本级 BRP 业务基线")
        self.assertEqual(payload["context"], json.loads(json.dumps(self.context, ensure_ascii=False)))
        self.assertIsNone(payload["formatTemplate"])
        self.assertNotIn(": ", messages[1]["content"][:30])  # JSON.stringify has no pretty spaces

        model_input = {"requirements": [], "note": "仅测试模型输入"}
        custom = build_brp_messages(self.context, self.template, model_input)
        payload = json.loads(custom[1]["content"])
        self.assertEqual(payload["context"], model_input)
        self.assertEqual(payload["formatTemplate"], {"name": "项目标准 PRD", "version": 2, "sections": ["1. 背景与目标", "2. 功能需求", "3. 业务规则与异常处理", "4. 验收标准", "5. 界面截图"]})
        system = custom[0]["content"]
        self.assertIn("【本项目专用格式，优先于上文默认章节建议】项目启用格式「项目标准 PRD v2」", system)
        self.assertIn("## 1. 背景与目标（可选，可留空或省略）", system)
        self.assertIn("## 2. 功能需求\n## 3. 业务规则与异常处理", system)
        self.assertIn("模板术语参考（仅术语，不是事实）：BRP、验收口径", system)

        prd = build_prd_messages(self.context, self.template)
        self.assertTrue(prd[0]["content"].startswith("你是个人产品工作台的版本变更交付规格负责人。"))
        self.assertIn("1. 背景与目标（可选，可留空或省略）", prd[0]["content"])
        self.assertIn("PRD 的 sections 请按以上标题与顺序输出", prd[0]["content"])
        payload = json.loads(prd[1]["content"])
        self.assertEqual(list(payload), ["task", "context", "formatTemplate"])
        self.assertEqual(payload["task"], "基于以下 BRP、版本需求点、需求设计与版本原型生成交付 PRD")
        self.assertEqual(payload["context"], json.loads(json.dumps(self.context, ensure_ascii=False)))
        self.assertEqual(payload["formatTemplate"]["sections"][0], "1. 背景与目标")

        inherited = dict(self.template, name="沿用 PRD 格式 · 项目标准 PRD")
        brp_inherited = build_brp_messages(self.context, inherited)[0]["content"]
        self.assertIn("（BRP 未单独上传模板，沿用 PRD 格式并排除截图章节）", brp_inherited)
        self.assertNotIn("5. 界面截图", brp_inherited)
        self.assertIn("4. 验收标准\n", brp_inherited)

    def test_initialized_template_guides_brp_and_prd_messages(self):
        template = build_default_delivery_template()
        self.assertEqual(template["id"], "builtin:delivery-template")
        self.assertEqual(template["sourceFormat"], "builtin")
        self.assertEqual([section["title"] for section in template["sections"]], ["适用范围", "业务背景", "限制条件", "需求实现"])
        self.assertTrue(all(section["required"] for section in template["sections"]))
        self.assertIn(["查询条件", "控件", "匹配方式", "说明"], template["tableHeaders"])

        brp_system = build_brp_messages(self.context, template)[0]["content"]
        self.assertIn("【本项目专用格式，优先于上文默认章节建议】项目启用格式「系统初始化模板 v1」", brp_system)
        self.assertIn("保持纯文字", brp_system)
        self.assertIn("模板正文子结构", brp_system)
        self.assertIn("- 2.1.2 功能需求描述", brp_system)
        self.assertIn("模板表格列参考", brp_system)
        self.assertIn("查询条件 | 控件 | 匹配方式 | 说明", brp_system)

        prd_system = build_prd_messages(self.context, template)[0]["content"]
        self.assertIn("正文按下方模板子结构组织", prd_system)
        self.assertIn("3. 非功能性需求（可选）", prd_system)
        self.assertIn("接口需求", prd_system)

    def test_parse_model_prd(self):
        fenced = '```json\n{"title":"PRD","version":"v1.0","sections":[{"title":"目标","body":"a"},{"title":"流程","body":"b"},{"title":"验收","body":"c"}]}\n```'
        parsed = parse_model_prd(fenced)
        self.assertEqual(len(parsed["sections"]), 3)
        self.assertEqual(parsed["sections"][0], {"id": "s1", "title": "目标", "body": "a"})
        self.assertEqual(parsed["title"], "PRD")
        self.assertEqual(parsed["version"], "v1.0")
        with self.assertRaisesRegex(ValueError, "没有返回可解析"):
            parse_model_prd("not json")
        with self.assertRaisesRegex(ValueError, "格式无效"):
            parse_model_prd('prefix {"sections": [ broken } suffix')
        with self.assertRaisesRegex(ValueError, "缺少有效章节"):
            parse_model_prd('{"title":"PRD","sections":[]}')
        with self.assertRaisesRegex(ValueError, "缺少有效章节"):
            parse_model_prd('{"title":"PRD","sections":"bad"}')
        with self.assertRaisesRegex(ValueError, "第 2 个章节标题为空"):
            parse_model_prd('{"sections":[{"title":"ok","body":""},{"title":"   ","body":"x"}]}')
        defaults = parse_model_prd('{"sections":[{"title":" 功能需求 ","body":" 正文 ","sourceRefs":[" REQ:1 ", "", null],"requirementPointIds":["p1"],"openQuestions":[]}]}')
        self.assertEqual(defaults["title"], "版本 PRD")
        self.assertEqual(defaults["version"], "v1.0")
        section = defaults["sections"][0]
        self.assertEqual(section["id"], "s1")
        self.assertEqual(section["title"], "功能需求")
        self.assertEqual(section["body"], "正文")
        self.assertEqual(section["sourceRefs"], ["REQ:1", "null"])
        self.assertEqual(section["requirementPointIds"], ["p1"])
        self.assertEqual(section["openQuestions"], [])
        optional_absent = parse_model_prd('{"sections":[{"id":"custom","title":"背景","body":"","sourceRefs":"bad"}]}')["sections"][0]
        self.assertEqual(optional_absent["id"], "custom")
        self.assertEqual(optional_absent["body"], "")
        self.assertNotIn("sourceRefs", optional_absent)
        self.assertEqual(parse_model_prd('{"sections":[{"title":"背景","body":""},{"title":"功能需求","body":"新增查询"},{"title":"角色与权限","body":""}]}')["sections"][0]["body"], "")

    def test_preflight_and_fence_helpers(self):
        broken = {"title": "PRD", "version": "v1.0", "sections": [{"id": "s1", "title": "1. 目标与范围", "body": "只写了目标。"}]}
        errors = preflight_prd_draft(self.context, broken)
        self.assertTrue(any("缺少必需章节" in message for message in errors))
        self.assertTrue(any("未覆盖版本需求" in message for message in errors))
        self.assertTrue(any("未覆盖需求点" in message for message in errors))
        self.assertTrue(any("PRD 正文过短" in message for message in errors))
        brp_errors = preflight_brp_draft(self.context, "# BRP\n\n## 1. 背景与问题\n\n一句空话。")
        self.assertTrue(brp_errors)
        self.assertIn("正文过短", brp_errors)
        self.assertTrue(any(message.startswith("缺少必需章节：") for message in brp_errors))
        self.assertTrue(any(message.startswith("未覆盖版本需求：") for message in brp_errors))
        market = "# BRP\n\n## 业务规则与例外\n\n## 验收口径\n\n## 本次变更需求与影响\n\n" + "批记录检索与受控导出" * 20 + "\n市场规模很大"
        self.assertIn("出现内部交付 BRP 不允许的市场分析 / 商业预测内容", preflight_brp_draft(self.context, market))
        self.assertEqual(strip_model_markdown_fence("```markdown\n# 标题\n\n正文\n```"), "# 标题\n\n正文")
        self.assertEqual(strip_model_markdown_fence("```md\nhello\n```"), "hello")
        self.assertEqual(strip_model_markdown_fence("  # 标题  "), "# 标题")
        self.assertEqual(strip_model_markdown_fence("```json\n{\"a\":1}\n```"), "json\n{\"a\":1}")
        self.assertEqual(strip_model_markdown_fence("```text\nx\n```"), "text\nx")

    def test_delivery_model_summary_and_plain_text(self):
        demo = delivery_model_summary({"provider": "demo", "model": "demo", "profiles": [{"id": "x", "name": "ignored"}]}, True)
        self.assertEqual(demo["name"], "演示模式（本地结构化草稿）")
        self.assertEqual(demo["provider"], "demo")
        self.assertEqual(set(demo), {"provider", "model", "name", "configured"})
        config = {"provider": "openai", "model": "gpt-x", "profileId": "p2", "profiles": [{"id": "p1", "name": "A"}, {"id": "p2", "name": "B"}]}
        self.assertEqual(delivery_model_summary(config, True)["name"], "B")
        config.pop("profileId")
        config["selectedModelId"] = "p1"
        self.assertEqual(delivery_model_summary(config, False)["name"], "A")
        config["profileId"] = "missing"
        self.assertEqual(delivery_model_summary(config, True)["name"], "gpt-x")
        config.pop("model")
        self.assertEqual(delivery_model_summary(config, True)["name"], "已配置模型")
        self.assertEqual(clean_plain_text("  **加粗** `code` [链接](https://x)  "), "加粗 code 链接")


class SemanticReviewTests(unittest.TestCase):
    def setUp(self):
        self.fx = DeliveryFixture()
        self.conn = self.fx.conn
        self.context = build_generation_context(self.conn, PROJECT_ID, VERSION_ID)

    def tearDown(self):
        self.fx.close()

    def test_parse_semantic_review_result(self):
        raw = (
            "```json\n" + json.dumps({
                "summary": "需补充异常路径",
                "issues": [
                    {"ruleId": "missing_rule_path", "severity": "block", "sectionTitle": "5. 功能需求", "quote": "导出后直接关闭",
                     "reason": "缺少失败恢复", "suggestion": "补充超时与重试提示"},
                    {"ruleId": "wording", "severity": "critical", "reason": "验收表述不可测试"},
                    {"ruleId": "drop-me", "severity": "block", "reason": "   "},
                    {"ruleId": "bad id!", "severity": "warn", "reason": "原因\n换行  空格"},
                ],
            }, ensure_ascii=False) + "\n```"
        )
        result = parse_semantic_review_result(raw)
        self.assertEqual(result["summary"], "需补充异常路径")
        self.assertEqual(len(result["issues"]), 3)
        first = result["issues"][0]
        self.assertEqual(first["severity"], "block")
        self.assertEqual(first["ruleId"], "missing_rule_path")
        self.assertEqual(first["id"], "review-1-missing_rule_path")
        self.assertEqual(first["sectionTitle"], "5. 功能需求")
        self.assertEqual(first["quote"], "导出后直接关闭")
        self.assertEqual(result["issues"][1]["severity"], "warn")
        self.assertEqual(result["issues"][1]["id"], "review-2-wording")
        self.assertEqual(result["issues"][1]["sectionTitle"], "")
        self.assertEqual(result["issues"][2]["ruleId"], "bad_id_")
        self.assertEqual(result["issues"][2]["id"], "review-4-bad_id_")
        self.assertEqual(result["issues"][2]["reason"], "原因 换行 空格")
        with self.assertRaisesRegex(ValueError, "没有返回可解析"):
            parse_semantic_review_result("not json")
        with self.assertRaisesRegex(ValueError, "缺少 issues 数组"):
            parse_semantic_review_result('{"issues":"bad"}')
        with self.assertRaisesRegex(ValueError, "原草稿未被修改"):
            parse_semantic_review_result('{"issues": [ bad ]}')
        empty = parse_semantic_review_result('{"summary":"没问题","issues":[]}')
        self.assertEqual(empty, {"summary": "没问题", "issues": []})
        no_rule = parse_semantic_review_result('{"issues":[{"reason":"有原因"}]}')
        self.assertEqual(no_rule["issues"][0]["ruleId"], "semantic_issue")
        self.assertEqual(no_rule["issues"][0]["severity"], "warn")
        self.assertEqual(len(parse_semantic_review_result('{"issues":[' + ",".join('{"reason":"r"}' for _ in range(40)) + "]}")["issues"]), 30)

    def test_review_messages(self):
        messages = build_semantic_review_messages("brp", self.context, "# BRP\n正文", ["缺少章节"], None)
        self.assertEqual([message["role"] for message in messages], ["system", "user"])
        system = messages[0]["content"]
        self.assertIn("你是独立的产品交付物语义审查员。", system)
        self.assertIn("unsupported_claim", system)
        self.assertIn("输出严格 JSON：", system)
        self.assertIn("不要输出 Markdown。", system)
        payload = json.loads(messages[1]["content"])
        self.assertEqual(payload["artifactKind"], "BRP")
        self.assertEqual(payload["reviewTask"], "审查版本级 BRP 业务基线：是否事实有来源、覆盖全部需求与需求点、规则与验收可执行，是否越界写页面细节或市场分析。")
        self.assertEqual(payload["deterministicValidationAlreadyReported"], ["缺少章节"])
        self.assertEqual(payload["sourceContext"], json.loads(json.dumps(self.context, ensure_ascii=False)))
        self.assertEqual(payload["draft"], "# BRP\n正文")
        self.assertIsNone(payload["formatTemplate"])

        template = {"name": "格式", "version": 2, "sections": [{"title": "功能需求"}, {"title": "验收标准"}]}
        prd = build_semantic_review_messages("prd", self.context, {"title": "PRD", "sections": []}, [], template)
        payload = json.loads(prd[1]["content"])
        self.assertEqual(payload["artifactKind"], "PRD")
        self.assertTrue(payload["reviewTask"].startswith("审查 PRD：是否承接 BRP"))
        self.assertEqual(payload["formatTemplate"], {"name": "格式", "version": 2, "requiredSections": ["功能需求", "验收标准"]})
        with self.assertRaisesRegex(ValueError, "原型语义审查不在模型审查范围内"):
            build_semantic_review_messages("prototype", self.context, "<html></html>", [], None)

    def test_review_persistence_states(self):
        self.assertEqual(empty_delivery_review(), {
            "status": "not_run", "reviewedAt": "", "model": "", "digest": "", "issues": [], "blockCount": 0, "warnCount": 0,
        })
        self.assertEqual(read_semantic_review(self.conn, "p1", "v1", "brp", "digest-a"), empty_delivery_review())
        warn = {"id": "r1", "ruleId": "missing_rule_path", "severity": "warn", "sectionTitle": "规则", "quote": "", "reason": "缺少恢复路径", "suggestion": "补充"}
        block = {"id": "r2", "ruleId": "contradiction", "severity": "block", "sectionTitle": "验收", "quote": "", "reason": "矛盾", "suggestion": ""}
        save_semantic_review(self.conn, "p1", "v1", "brp", "digest-a", "mock-model", [warn, block])
        state = read_semantic_review(self.conn, "p1", "v1", "brp", "digest-a")
        self.assertEqual(state["status"], "issues")
        self.assertEqual(state["model"], "mock-model")
        self.assertEqual(state["digest"], "digest-a")
        self.assertEqual(state["issues"], [warn, block])
        self.assertEqual(state["blockCount"], 1)
        self.assertEqual(state["warnCount"], 1)
        self.assertTrue(state["reviewedAt"].endswith("Z"))
        stale = read_semantic_review(self.conn, "p1", "v1", "brp", "digest-b")
        self.assertEqual(stale["status"], "stale")
        self.assertEqual(stale["blockCount"], 1)
        save_semantic_review(self.conn, "p1", "v1", "prd", "digest-p", "mock-model", [])
        passed = read_semantic_review(self.conn, "p1", "v1", "prd", "digest-p")
        self.assertEqual(passed["status"], "passed")
        self.assertEqual(passed["issues"], [])
        self.assertEqual(read_semantic_review(self.conn, "p1", "v1", "prototype", "digest-x")["status"], "not_run")
        # Malformed stored JSON never breaks callers.
        self.conn.execute("INSERT INTO settings (key, value) VALUES (?, ?)", ("delivery_review:p9:v9:brp", "{not json"))
        self.conn.commit()
        self.assertEqual(read_semantic_review(self.conn, "p9", "v9", "brp", "d")["status"], "not_run")
        self.assertEqual(read_semantic_review(self.conn, "p9", "v9", "brp", "d"), empty_delivery_review())

    def test_review_persists_in_file_database(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "workbench.sqlite3")
            fx = DeliveryFixture(path)
            try:
                save_semantic_review(fx.conn, "p1", "v1", "brp", "d1", "m", [])
                fx.conn.close()
                fx.conn = sqlite3.connect(path)
                fx.conn.row_factory = sqlite3.Row
                self.assertEqual(read_semantic_review(fx.conn, "p1", "v1", "brp", "d1")["status"], "passed")
                self.assertEqual(read_semantic_review(fx.conn, "p1", "v1", "brp", "d2")["status"], "stale")
            finally:
                fx.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
