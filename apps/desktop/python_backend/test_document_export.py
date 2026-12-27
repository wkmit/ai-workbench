"""Focused tests for the deterministic document-export port.

Run from apps/desktop/python_backend:
    python -m unittest test_document_export -v

Parity evidence
---------------
* ``GOLDEN_CASES`` was produced by running the real TypeScript reference
  (``src/main/documentExport.ts`` + marked 18.4.2 + Intl zh-CN) against the same
  persisted fixture in ``WorkspaceDatabase``.  Each entry embeds the complete
  expected Markdown plus SHA-256 digests of the Markdown and rendered HTML, so
  the assertions below are byte-for-byte comparisons.
* ``GOLDEN_SAMPLE_PRD_HTML`` is the complete TypeScript HTML output for the
  PRD-with-screenshots case.
* ``MARKED_GOLDEN`` holds real marked v18.4.2 (gfm: true, breaks: true) output
  for a corpus of Markdown constructs, used to pin the small Python port of
  marked's renderer.

The fixture confirmation timestamps are local wall-clock strings (no offset),
so the evidence-time assertions are independent of the host time zone.  The
golden ``generatedAt`` is passed back through the ``now`` argument, keeping the
test deterministic.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

try:  # package import (python -m unittest apps.desktop.python_backend.test_document_export)
    from . import document_export as de
except ImportError:  # top-level import when cwd is python_backend
    import document_export as de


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
"""

NOW = "2026-01-01T00:00:00.000Z"
PROJECT_ID = "p1"
UNIT_ID = "bu1"
VERSION_ID = "v1"

PNG_BYTES = bytes.fromhex("89504e470d0a1a0a0000000d49484452")
JPG_BYTES = bytes.fromhex("ffd8ffe000104a46494600010100000100010000ffd9")

BRP_TITLE = "交付中心试点项目 · 版本 v0.1 BRP"
PRD_TITLE = "交付中心试点项目 · 版本 v0.1 PRD"

BRP_CONTENT = ('# 交付中心试点项目 · 版本 v0.1 BRP\n'
 '\n'
 '> 版本：主业务单元 / v0.1 · 本地结构化草稿（未调用模型）\n'
 '\n'
 '## 1. 背景与问题\n'
 '\n'
 '审核前快速找到批记录，导出必须审批并加水印。来源：[来源: REQ:r1]。\n'
 '\n'
 '### 1.1 本期范围\n'
 '\n'
 '- 批记录检索（P0）\n'
 '  - 按批号与审核周期筛选\n'
 '  - 查看命中记录\n'
 '- **受控导出**：导出前必须审批，文件带水印并保留审计记录。\n'
 '\n'
 '## 2. 业务规则与例外\n'
 '\n'
 '| 场景 | 规则 | 例外 |\n'
 '|:---|:---:|---:|\n'
 '| 检索 | 只读 | 无 |\n'
 '| 导出 | 需审批 | `合规负责人` 可加签 |\n'
 '\n'
 '1. 收到审核通知\n'
 '2. 批记录检索\n'
 '3. 受控导出审批\n'
 '4. 加水印导出\n'
 '\n'
 '```json\n'
 '{"result": "ok", "note": "a < b & c"}\n'
 '```\n'
 '\n'
 '> 确认前请核对引用的需求。')

PRD_SECTIONS = [{'id': 's1', 'title': '1. 版本目标与范围', 'body': '本期仅调整批记录检索与受控导出。\n\n- **目标**：审核前快速定位批记录\n- 来源：[来源: REQ:r1]'},
 {'id': 's2',
  'title': '2. 功能需求',
  'body': '### 2.1 批记录检索\n'
          '\n'
          '- 需求编号：REQ-001\n'
          '- 优先级：P0\n'
          '\n'
          '| 页面 | 能力 |\n'
          '| --- | --- |\n'
          '| 检索页 | 按批号筛选 |\n'
          '\n'
          '> 待确认：是否需要导出水印配置？'},
 {'id': 's3', 'title': '3. 验收标准', 'body': '1. 可按批号检索\n2. 导出需审批并带水印\n\n---\n\n结束。'}]

PRD_SHOTS = [{'id': 'shot-1',
  'requirementId': 'r1',
  'requirementTitle': '批记录检索与受控导出',
  'screenTitle': '批记录检索',
  'filePath': 'files/prd-screenshots/search.png',
  'capturedAt': '2026-01-01T00:00:00.000Z'},
 {'id': 'shot-2',
  'requirementId': 'r1',
  'requirementTitle': '批记录检索与受控导出',
  'screenTitle': '受控导出',
  'filePath': 'files/prd-screenshots/export.jpg',
  'capturedAt': '2026-01-01T00:00:00.000Z'}]

BRP_CONFIRMATION = {'confirmedAt': '2026-01-01T00:00:00',
 'localUserLabel': '测试用户',
 'acceptedDeterministicWarnings': [{'id': 'brp-todo', 'message': 'BRP 仍有待确认信息'},
                                   {'id': 'brp-missing-sources', 'message': 'BRP 未识别到来源标注'}],
 'acceptedReviewWarnings': [{'id': 'review-1', 'severity': 'warn', 'message': '语义审查提示'}],
 'reviewModel': 'demo-review',
 'reviewDigest': 'abcdef0123456789abcdef0123456789',
 'reviewReviewedAt': '2026-01-02T03:04:05'}

PRD_CONFIRMATION = {'confirmedAt': '2026-02-03T04:05:06',
 'localUserLabel': '',
 'acceptedDeterministicWarnings': [{'id': 'prd-w-1', 'message': '提示 1'},
                                   {'id': 'prd-w-2', 'message': '提示 2'},
                                   {'id': 'prd-w-3', 'message': '提示 3'},
                                   {'id': 'prd-w-4', 'message': '提示 4'},
                                   {'id': 'prd-w-5', 'message': '提示 5'},
                                   {'id': 'prd-w-6', 'message': '提示 6'},
                                   {'id': 'prd-w-7', 'message': '提示 7'},
                                   {'id': 'prd-w-8', 'message': '提示 8'},
                                   {'id': 'prd-w-9', 'message': '提示 9'},
                                   {'id': 'prd-w-10', 'message': '提示 10'}],
 'acceptedReviewWarnings': [],
 'reviewModel': '',
 'reviewDigest': '',
 'reviewReviewedAt': ''}

GOLDEN_CASES = {'brp_unconfirmed': {'kind': 'brp',
                     'title': '交付中心试点项目 · 版本 v0.1 BRP',
                     'projectName': '交付中心试点项目',
                     'unitName': '主业务单元',
                     'versionLabel': 'v0.1',
                     'documentVersion': 'v0.1',
                     'status': '草稿',
                     'generatedAt': '2026/12/26 22:42',
                     'markdown': '# 交付中心试点项目 · 版本 v0.1 BRP\n'
                                 '\n'
                                 '> 文档类型：BRP（版本级业务需求基线）\n'
                                 '> 项目：交付中心试点项目 · 业务单元：主业务单元 · 版本：v0.1\n'
                                 '> 状态：草稿 · 导出时间：2026/12/26 22:42\n'
                                 '> 工作台导出草稿，未经人工审核不得作为对外承诺。\n'
                                 '\n'
                                 '> 版本：主业务单元 / v0.1 · 本地结构化草稿（未调用模型）\n'
                                 '\n'
                                 '\n'
                                 '**目录**\n'
                                 '\n'
                                 '- [交付中心试点项目 · 版本 v0.1 BRP](#交付中心试点项目-·-版本-v01-brp)\n'
                                 '  - [1. 背景与问题](#1-背景与问题)\n'
                                 '    - [1.1 本期范围](#11-本期范围)\n'
                                 '  - [2. 业务规则与例外](#2-业务规则与例外)\n'
                                 '\n'
                                 '## 1. 背景与问题\n'
                                 '\n'
                                 '审核前快速找到批记录，导出必须审批并加水印。来源：[来源: REQ:r1]。\n'
                                 '\n'
                                 '### 1.1 本期范围\n'
                                 '\n'
                                 '- 批记录检索（P0）\n'
                                 '  - 按批号与审核周期筛选\n'
                                 '  - 查看命中记录\n'
                                 '- **受控导出**：导出前必须审批，文件带水印并保留审计记录。\n'
                                 '\n'
                                 '## 2. 业务规则与例外\n'
                                 '\n'
                                 '| 场景 | 规则 | 例外 |\n'
                                 '|:---|:---:|---:|\n'
                                 '| 检索 | 只读 | 无 |\n'
                                 '| 导出 | 需审批 | `合规负责人` 可加签 |\n'
                                 '\n'
                                 '1. 收到审核通知\n'
                                 '2. 批记录检索\n'
                                 '3. 受控导出审批\n'
                                 '4. 加水印导出\n'
                                 '\n'
                                 '```json\n'
                                 '{"result": "ok", "note": "a < b & c"}\n'
                                 '```\n'
                                 '\n'
                                 '> 确认前请核对引用的需求。',
                     'screenshotsMarkdown': '',
                     'screenshots': [],
                     'htmlSha256': '5faf920cf7879585c30cf795fe16bba005e2dd81ce09146091d1e0013b08b99a',
                     'markdownSha256': '0e18258f1203bad26d3b143079fd65b08f15928d93c1962b4b170580b3f2c6e9',
                     'htmlLength': 6151},
 'prd_unconfirmed_with_shots': {'kind': 'prd',
                                'title': '交付中心试点项目 · 版本 v0.1 PRD',
                                'projectName': '交付中心试点项目',
                                'unitName': '主业务单元',
                                'versionLabel': 'v0.1',
                                'documentVersion': 'v1.0',
                                'status': '草稿',
                                'generatedAt': '2026/12/26 22:42',
                                'markdown': '# 交付中心试点项目 · 版本 v0.1 PRD\n'
                                            '\n'
                                            '> 文档类型：PRD（版本级产品需求文档）\n'
                                            '> 项目：交付中心试点项目 · 业务单元：主业务单元 · 版本：v0.1 · PRD 文档版本：v1.0\n'
                                            '> 状态：草稿 · 导出时间：2026/12/26 22:42\n'
                                            '> 工作台导出草稿，未经人工审核不得作为对外承诺。\n'
                                            '\n'
                                            '\n'
                                            '**目录**\n'
                                            '\n'
                                            '- [交付中心试点项目 · 版本 v0.1 PRD](#交付中心试点项目-·-版本-v01-prd)\n'
                                            '  - [1. 版本目标与范围](#1-版本目标与范围)\n'
                                            '  - [2. 功能需求](#2-功能需求)\n'
                                            '    - [2.1 批记录检索](#21-批记录检索)\n'
                                            '  - [3. 验收标准](#3-验收标准)\n'
                                            '  - [附录：版本原型截图](#附录版本原型截图)\n'
                                            '    - [图 1 · 批记录检索与受控导出 · 批记录检索](#图-1-·-批记录检索与受控导出-·-批记录检索)\n'
                                            '    - [图 2 · 批记录检索与受控导出 · 受控导出](#图-2-·-批记录检索与受控导出-·-受控导出)\n'
                                            '\n'
                                            '## 1. 版本目标与范围\n'
                                            '\n'
                                            '本期仅调整批记录检索与受控导出。\n'
                                            '\n'
                                            '- **目标**：审核前快速定位批记录\n'
                                            '- 来源：[来源: REQ:r1]\n'
                                            '\n'
                                            '## 2. 功能需求\n'
                                            '\n'
                                            '### 2.1 批记录检索\n'
                                            '\n'
                                            '- 需求编号：REQ-001\n'
                                            '- 优先级：P0\n'
                                            '\n'
                                            '| 页面 | 能力 |\n'
                                            '| --- | --- |\n'
                                            '| 检索页 | 按批号筛选 |\n'
                                            '\n'
                                            '> 待确认：是否需要导出水印配置？\n'
                                            '\n'
                                            '## 3. 验收标准\n'
                                            '\n'
                                            '1. 可按批号检索\n'
                                            '2. 导出需审批并带水印\n'
                                            '\n'
                                            '---\n'
                                            '\n'
                                            '结束。\n'
                                            '\n'
                                            '## 附录：版本原型截图\n'
                                            '\n'
                                            '### 图 1 · 批记录检索与受控导出 · 批记录检索\n'
                                            '\n'
                                            '![批记录检索与受控导出 · 批记录检索](data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==)\n'
                                            '\n'
                                            '### 图 2 · 批记录检索与受控导出 · 受控导出\n'
                                            '\n'
                                            '![批记录检索与受控导出 · '
                                            '受控导出](data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==)\n',
                                'screenshotsMarkdown': '\n'
                                                       '\n'
                                                       '## 附录：版本原型截图\n'
                                                       '\n'
                                                       '### 图 1 · 批记录检索与受控导出 · 批记录检索\n'
                                                       '\n'
                                                       '![批记录检索与受控导出 · '
                                                       '批记录检索](data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==)\n'
                                                       '\n'
                                                       '### 图 2 · 批记录检索与受控导出 · 受控导出\n'
                                                       '\n'
                                                       '![批记录检索与受控导出 · '
                                                       '受控导出](data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==)\n',
                                'screenshots': [{'title': '批记录检索与受控导出 · 批记录检索',
                                                 'kind': 'png',
                                                 'dataBase64': 'iVBORw0KGgoAAAANSUhEUg=='},
                                                {'title': '批记录检索与受控导出 · 受控导出',
                                                 'kind': 'jpg',
                                                 'dataBase64': '/9j/4AAQSkZJRgABAQAAAQABAAD/2Q=='}],
                                'htmlSha256': 'b00c32b81c84d0c074c8f23c5e572ccaa7d7b4cf51ed35cc7053391c94453980',
                                'markdownSha256': 'f5c78733b75c99f1ce6a299316d4ca44b8cfac96f6055f8de18fe7af1cee5f57',
                                'htmlLength': 6787},
 'brp_draft': {'kind': 'brp',
               'title': '交付中心试点项目 · 版本 v0.1 BRP',
               'projectName': '交付中心试点项目',
               'unitName': '主业务单元',
               'versionLabel': 'v0.1',
               'documentVersion': 'v0.1',
               'status': '草稿',
               'generatedAt': '2026/12/26 22:42',
               'markdown': '# 交付中心试点项目 · 版本 v0.1 BRP\n'
                           '\n'
                           '> 文档类型：BRP（版本级业务需求基线）\n'
                           '> 项目：交付中心试点项目 · 业务单元：主业务单元 · 版本：v0.1\n'
                           '> 状态：草稿 · 导出时间：2026/12/26 22:42\n'
                           '> 工作台导出草稿，未经人工审核不得作为对外承诺。\n'
                           '> 确认记录：测试用户 · 2026/01/01 00:00:00\n'
                           '> 确认内容指纹：a9d87136c8cc29ce…\n'
                           '> 语义审查：demo-review · 2026/01/02 03:04:05 · 审查指纹 abcdef0123456789…\n'
                           '> 已接受提示：3 项（brp-todo、brp-missing-sources、review-1）\n'
                           '\n'
                           '> 版本：主业务单元 / v0.1 · 本地结构化草稿（未调用模型）\n'
                           '\n'
                           '\n'
                           '**目录**\n'
                           '\n'
                           '- [交付中心试点项目 · 版本 v0.1 BRP](#交付中心试点项目-·-版本-v01-brp)\n'
                           '  - [1. 背景与问题](#1-背景与问题)\n'
                           '    - [1.1 本期范围](#11-本期范围)\n'
                           '  - [2. 业务规则与例外](#2-业务规则与例外)\n'
                           '\n'
                           '## 1. 背景与问题\n'
                           '\n'
                           '审核前快速找到批记录，导出必须审批并加水印。来源：[来源: REQ:r1]。\n'
                           '\n'
                           '### 1.1 本期范围\n'
                           '\n'
                           '- 批记录检索（P0）\n'
                           '  - 按批号与审核周期筛选\n'
                           '  - 查看命中记录\n'
                           '- **受控导出**：导出前必须审批，文件带水印并保留审计记录。\n'
                           '\n'
                           '## 2. 业务规则与例外\n'
                           '\n'
                           '| 场景 | 规则 | 例外 |\n'
                           '|:---|:---:|---:|\n'
                           '| 检索 | 只读 | 无 |\n'
                           '| 导出 | 需审批 | `合规负责人` 可加签 |\n'
                           '\n'
                           '1. 收到审核通知\n'
                           '2. 批记录检索\n'
                           '3. 受控导出审批\n'
                           '4. 加水印导出\n'
                           '\n'
                           '```json\n'
                           '{"result": "ok", "note": "a < b & c"}\n'
                           '```\n'
                           '\n'
                           '> 确认前请核对引用的需求。',
               'screenshotsMarkdown': '',
               'screenshots': [],
               'htmlSha256': '8208d210846af580413e788911d87bc69fe30db32a1ebee12eaafd6e32122c39',
               'markdownSha256': '6908320485e10bc1932a3ad8d2577d06a9b1240f4aff15a433ca82568c208d97',
               'htmlLength': 6333},
 'brp_confirmed': {'kind': 'brp',
                   'title': '交付中心试点项目 · 版本 v0.1 BRP',
                   'projectName': '交付中心试点项目',
                   'unitName': '主业务单元',
                   'versionLabel': 'v0.1',
                   'documentVersion': 'v0.1',
                   'status': '已确认基线',
                   'generatedAt': '2026/12/26 22:42',
                   'markdown': '# 交付中心试点项目 · 版本 v0.1 BRP\n'
                               '\n'
                               '> 文档类型：BRP（版本级业务需求基线）\n'
                               '> 项目：交付中心试点项目 · 业务单元：主业务单元 · 版本：v0.1\n'
                               '> 状态：已确认基线 · 导出时间：2026/12/26 22:42\n'
                               '> 本文档为工作台人工确认的基线版本，仅代表该版本范围内约定。\n'
                               '> 确认记录：测试用户 · 2026/01/01 00:00:00\n'
                               '> 确认内容指纹：a9d87136c8cc29ce…\n'
                               '> 语义审查：demo-review · 2026/01/02 03:04:05 · 审查指纹 abcdef0123456789…\n'
                               '> 已接受提示：3 项（brp-todo、brp-missing-sources、review-1）\n'
                               '\n'
                               '> 版本：主业务单元 / v0.1 · 本地结构化草稿（未调用模型）\n'
                               '\n'
                               '\n'
                               '**目录**\n'
                               '\n'
                               '- [交付中心试点项目 · 版本 v0.1 BRP](#交付中心试点项目-·-版本-v01-brp)\n'
                               '  - [1. 背景与问题](#1-背景与问题)\n'
                               '    - [1.1 本期范围](#11-本期范围)\n'
                               '  - [2. 业务规则与例外](#2-业务规则与例外)\n'
                               '\n'
                               '## 1. 背景与问题\n'
                               '\n'
                               '审核前快速找到批记录，导出必须审批并加水印。来源：[来源: REQ:r1]。\n'
                               '\n'
                               '### 1.1 本期范围\n'
                               '\n'
                               '- 批记录检索（P0）\n'
                               '  - 按批号与审核周期筛选\n'
                               '  - 查看命中记录\n'
                               '- **受控导出**：导出前必须审批，文件带水印并保留审计记录。\n'
                               '\n'
                               '## 2. 业务规则与例外\n'
                               '\n'
                               '| 场景 | 规则 | 例外 |\n'
                               '|:---|:---:|---:|\n'
                               '| 检索 | 只读 | 无 |\n'
                               '| 导出 | 需审批 | `合规负责人` 可加签 |\n'
                               '\n'
                               '1. 收到审核通知\n'
                               '2. 批记录检索\n'
                               '3. 受控导出审批\n'
                               '4. 加水印导出\n'
                               '\n'
                               '```json\n'
                               '{"result": "ok", "note": "a < b & c"}\n'
                               '```\n'
                               '\n'
                               '> 确认前请核对引用的需求。',
                   'screenshotsMarkdown': '',
                   'screenshots': [],
                   'htmlSha256': 'c7400a7aca601ac15a85d55640fdaf7a6974bf0866822c0bbd505c356058782f',
                   'markdownSha256': '679fc30ab278deb67dd24e31b5957943cabab4b325c1661a80912f7f332e0f89',
                   'htmlLength': 6322},
 'prd_draft_no_shots': {'kind': 'prd',
                        'title': '交付中心试点项目 · 版本 v0.1 PRD',
                        'projectName': '交付中心试点项目',
                        'unitName': '主业务单元',
                        'versionLabel': 'v0.1',
                        'documentVersion': 'v1.0',
                        'status': '草稿',
                        'generatedAt': '2026/12/26 22:42',
                        'markdown': '# 交付中心试点项目 · 版本 v0.1 PRD\n'
                                    '\n'
                                    '> 文档类型：PRD（版本级产品需求文档）\n'
                                    '> 项目：交付中心试点项目 · 业务单元：主业务单元 · 版本：v0.1 · PRD 文档版本：v1.0\n'
                                    '> 状态：草稿 · 导出时间：2026/12/26 22:42\n'
                                    '> 工作台导出草稿，未经人工审核不得作为对外承诺。\n'
                                    '> 确认记录：本机用户 · 2026/02/03 04:05:06\n'
                                    '> 确认内容指纹：cf0477af65530e3b…\n'
                                    '> 已接受提示：10 项（prd-w-1、prd-w-2、prd-w-3、prd-w-4、prd-w-5、prd-w-6、prd-w-7、prd-w-8 等）\n'
                                    '\n'
                                    '\n'
                                    '**目录**\n'
                                    '\n'
                                    '- [交付中心试点项目 · 版本 v0.1 PRD](#交付中心试点项目-·-版本-v01-prd)\n'
                                    '  - [1. 版本目标与范围](#1-版本目标与范围)\n'
                                    '  - [2. 功能需求](#2-功能需求)\n'
                                    '    - [2.1 批记录检索](#21-批记录检索)\n'
                                    '  - [3. 验收标准](#3-验收标准)\n'
                                    '\n'
                                    '## 1. 版本目标与范围\n'
                                    '\n'
                                    '本期仅调整批记录检索与受控导出。\n'
                                    '\n'
                                    '- **目标**：审核前快速定位批记录\n'
                                    '- 来源：[来源: REQ:r1]\n'
                                    '\n'
                                    '## 2. 功能需求\n'
                                    '\n'
                                    '### 2.1 批记录检索\n'
                                    '\n'
                                    '- 需求编号：REQ-001\n'
                                    '- 优先级：P0\n'
                                    '\n'
                                    '| 页面 | 能力 |\n'
                                    '| --- | --- |\n'
                                    '| 检索页 | 按批号筛选 |\n'
                                    '\n'
                                    '> 待确认：是否需要导出水印配置？\n'
                                    '\n'
                                    '## 3. 验收标准\n'
                                    '\n'
                                    '1. 可按批号检索\n'
                                    '2. 导出需审批并带水印\n'
                                    '\n'
                                    '---\n'
                                    '\n'
                                    '结束。',
                        'screenshotsMarkdown': '',
                        'screenshots': [],
                        'htmlSha256': '273aa570eff29855bb425a6bd5117b1df846889b1b6c26fe22255be8f04b8a35',
                        'markdownSha256': '147a4608dbfdca5a1e26314829cfd719e1a35e56ea6c12e3e877ef2c980bc5ed',
                        'htmlLength': 6025},
 'prd_draft_with_shots': {'kind': 'prd',
                          'title': '交付中心试点项目 · 版本 v0.1 PRD',
                          'projectName': '交付中心试点项目',
                          'unitName': '主业务单元',
                          'versionLabel': 'v0.1',
                          'documentVersion': 'v1.0',
                          'status': '草稿',
                          'generatedAt': '2026/12/26 22:42',
                          'markdown': '# 交付中心试点项目 · 版本 v0.1 PRD\n'
                                      '\n'
                                      '> 文档类型：PRD（版本级产品需求文档）\n'
                                      '> 项目：交付中心试点项目 · 业务单元：主业务单元 · 版本：v0.1 · PRD 文档版本：v1.0\n'
                                      '> 状态：草稿 · 导出时间：2026/12/26 22:42\n'
                                      '> 工作台导出草稿，未经人工审核不得作为对外承诺。\n'
                                      '> 确认记录：本机用户 · 2026/02/03 04:05:06\n'
                                      '> 确认内容指纹：cf0477af65530e3b…\n'
                                      '> 已接受提示：10 项（prd-w-1、prd-w-2、prd-w-3、prd-w-4、prd-w-5、prd-w-6、prd-w-7、prd-w-8 '
                                      '等）\n'
                                      '\n'
                                      '\n'
                                      '**目录**\n'
                                      '\n'
                                      '- [交付中心试点项目 · 版本 v0.1 PRD](#交付中心试点项目-·-版本-v01-prd)\n'
                                      '  - [1. 版本目标与范围](#1-版本目标与范围)\n'
                                      '  - [2. 功能需求](#2-功能需求)\n'
                                      '    - [2.1 批记录检索](#21-批记录检索)\n'
                                      '  - [3. 验收标准](#3-验收标准)\n'
                                      '  - [附录：版本原型截图](#附录版本原型截图)\n'
                                      '    - [图 1 · 批记录检索与受控导出 · 批记录检索](#图-1-·-批记录检索与受控导出-·-批记录检索)\n'
                                      '    - [图 2 · 批记录检索与受控导出 · 受控导出](#图-2-·-批记录检索与受控导出-·-受控导出)\n'
                                      '\n'
                                      '## 1. 版本目标与范围\n'
                                      '\n'
                                      '本期仅调整批记录检索与受控导出。\n'
                                      '\n'
                                      '- **目标**：审核前快速定位批记录\n'
                                      '- 来源：[来源: REQ:r1]\n'
                                      '\n'
                                      '## 2. 功能需求\n'
                                      '\n'
                                      '### 2.1 批记录检索\n'
                                      '\n'
                                      '- 需求编号：REQ-001\n'
                                      '- 优先级：P0\n'
                                      '\n'
                                      '| 页面 | 能力 |\n'
                                      '| --- | --- |\n'
                                      '| 检索页 | 按批号筛选 |\n'
                                      '\n'
                                      '> 待确认：是否需要导出水印配置？\n'
                                      '\n'
                                      '## 3. 验收标准\n'
                                      '\n'
                                      '1. 可按批号检索\n'
                                      '2. 导出需审批并带水印\n'
                                      '\n'
                                      '---\n'
                                      '\n'
                                      '结束。\n'
                                      '\n'
                                      '## 附录：版本原型截图\n'
                                      '\n'
                                      '### 图 1 · 批记录检索与受控导出 · 批记录检索\n'
                                      '\n'
                                      '![批记录检索与受控导出 · 批记录检索](data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==)\n'
                                      '\n'
                                      '### 图 2 · 批记录检索与受控导出 · 受控导出\n'
                                      '\n'
                                      '![批记录检索与受控导出 · 受控导出](data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==)\n',
                          'screenshotsMarkdown': '\n'
                                                 '\n'
                                                 '## 附录：版本原型截图\n'
                                                 '\n'
                                                 '### 图 1 · 批记录检索与受控导出 · 批记录检索\n'
                                                 '\n'
                                                 '![批记录检索与受控导出 · '
                                                 '批记录检索](data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==)\n'
                                                 '\n'
                                                 '### 图 2 · 批记录检索与受控导出 · 受控导出\n'
                                                 '\n'
                                                 '![批记录检索与受控导出 · '
                                                 '受控导出](data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==)\n',
                          'screenshots': [{'title': '批记录检索与受控导出 · 批记录检索',
                                           'kind': 'png',
                                           'dataBase64': 'iVBORw0KGgoAAAANSUhEUg=='},
                                          {'title': '批记录检索与受控导出 · 受控导出',
                                           'kind': 'jpg',
                                           'dataBase64': '/9j/4AAQSkZJRgABAQAAAQABAAD/2Q=='}],
                          'htmlSha256': 'c38708fd445595714fbc0bfbb8c5b063fd6d89cacd3dfad2cb0a1c0ccf0b5560',
                          'markdownSha256': '4f8a0a19966110da2283e6e8372d8fc8c4aeafa138d7b446649f029832f0ad30',
                          'htmlLength': 6931},
 'prd_confirmed_with_shots': {'kind': 'prd',
                              'title': '交付中心试点项目 · 版本 v0.1 PRD',
                              'projectName': '交付中心试点项目',
                              'unitName': '主业务单元',
                              'versionLabel': 'v0.1',
                              'documentVersion': 'v1.0',
                              'status': '已确认基线',
                              'generatedAt': '2026/12/26 22:42',
                              'markdown': '# 交付中心试点项目 · 版本 v0.1 PRD\n'
                                          '\n'
                                          '> 文档类型：PRD（版本级产品需求文档）\n'
                                          '> 项目：交付中心试点项目 · 业务单元：主业务单元 · 版本：v0.1 · PRD 文档版本：v1.0\n'
                                          '> 状态：已确认基线 · 导出时间：2026/12/26 22:42\n'
                                          '> 本文档为工作台人工确认的基线版本，仅代表该版本范围内约定。\n'
                                          '> 确认记录：本机用户 · 2026/02/03 04:05:06\n'
                                          '> 确认内容指纹：cf0477af65530e3b…\n'
                                          '> 已接受提示：10 '
                                          '项（prd-w-1、prd-w-2、prd-w-3、prd-w-4、prd-w-5、prd-w-6、prd-w-7、prd-w-8 等）\n'
                                          '\n'
                                          '\n'
                                          '**目录**\n'
                                          '\n'
                                          '- [交付中心试点项目 · 版本 v0.1 PRD](#交付中心试点项目-·-版本-v01-prd)\n'
                                          '  - [1. 版本目标与范围](#1-版本目标与范围)\n'
                                          '  - [2. 功能需求](#2-功能需求)\n'
                                          '    - [2.1 批记录检索](#21-批记录检索)\n'
                                          '  - [3. 验收标准](#3-验收标准)\n'
                                          '  - [附录：版本原型截图](#附录版本原型截图)\n'
                                          '    - [图 1 · 批记录检索与受控导出 · 批记录检索](#图-1-·-批记录检索与受控导出-·-批记录检索)\n'
                                          '    - [图 2 · 批记录检索与受控导出 · 受控导出](#图-2-·-批记录检索与受控导出-·-受控导出)\n'
                                          '\n'
                                          '## 1. 版本目标与范围\n'
                                          '\n'
                                          '本期仅调整批记录检索与受控导出。\n'
                                          '\n'
                                          '- **目标**：审核前快速定位批记录\n'
                                          '- 来源：[来源: REQ:r1]\n'
                                          '\n'
                                          '## 2. 功能需求\n'
                                          '\n'
                                          '### 2.1 批记录检索\n'
                                          '\n'
                                          '- 需求编号：REQ-001\n'
                                          '- 优先级：P0\n'
                                          '\n'
                                          '| 页面 | 能力 |\n'
                                          '| --- | --- |\n'
                                          '| 检索页 | 按批号筛选 |\n'
                                          '\n'
                                          '> 待确认：是否需要导出水印配置？\n'
                                          '\n'
                                          '## 3. 验收标准\n'
                                          '\n'
                                          '1. 可按批号检索\n'
                                          '2. 导出需审批并带水印\n'
                                          '\n'
                                          '---\n'
                                          '\n'
                                          '结束。\n'
                                          '\n'
                                          '## 附录：版本原型截图\n'
                                          '\n'
                                          '### 图 1 · 批记录检索与受控导出 · 批记录检索\n'
                                          '\n'
                                          '![批记录检索与受控导出 · 批记录检索](data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==)\n'
                                          '\n'
                                          '### 图 2 · 批记录检索与受控导出 · 受控导出\n'
                                          '\n'
                                          '![批记录检索与受控导出 · '
                                          '受控导出](data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==)\n',
                              'screenshotsMarkdown': '\n'
                                                     '\n'
                                                     '## 附录：版本原型截图\n'
                                                     '\n'
                                                     '### 图 1 · 批记录检索与受控导出 · 批记录检索\n'
                                                     '\n'
                                                     '![批记录检索与受控导出 · '
                                                     '批记录检索](data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==)\n'
                                                     '\n'
                                                     '### 图 2 · 批记录检索与受控导出 · 受控导出\n'
                                                     '\n'
                                                     '![批记录检索与受控导出 · '
                                                     '受控导出](data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==)\n',
                              'screenshots': [{'title': '批记录检索与受控导出 · 批记录检索',
                                               'kind': 'png',
                                               'dataBase64': 'iVBORw0KGgoAAAANSUhEUg=='},
                                              {'title': '批记录检索与受控导出 · 受控导出',
                                               'kind': 'jpg',
                                               'dataBase64': '/9j/4AAQSkZJRgABAQAAAQABAAD/2Q=='}],
                              'htmlSha256': '5489d28403d426f86a3b0ffebcf3ebdc61cdc20d6608dcff460d1b2ec78cbc59',
                              'markdownSha256': 'f202b67d92d5c984666aa3d6e6218da73b1b8df0f9bda1e775bf170507873405',
                              'htmlLength': 6920}}

GOLDEN_SAMPLE_PRD_HTML = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>交付中心试点项目 · 版本 v0.1 PRD</title>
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
<section class="cover"><div class="cover-kind">PRD · PRODUCT REQUIREMENT DOCUMENT</div><div class="cover-title">交付中心试点项目 · 版本 v0.1 PRD</div><div class="cover-sub">AI 工作台 · 交付中心试点项目 · v0.1</div><table class="cover-meta"><tr><td>项目</td><td>交付中心试点项目</td></tr><tr><td>业务单元</td><td>主业务单元</td></tr><tr><td>业务版本</td><td>v0.1</td></tr><tr><td>文档版本</td><td>v1.0</td></tr><tr><td>导出时间</td><td>2026/12/26 22:42</td></tr><tr><td>状态</td><td>草稿</td></tr></table><div class="cover-status">草稿 · 仅供评审，不构成正式承诺</div></section>
<section class="toc-page"><h1 class="toc-title">目录</h1><nav class="toc-list"><a class="toc-item level-1" href="#doc-交付中心试点项目-·-版本-v01-prd">交付中心试点项目 · 版本 v0.1 PRD</a><a class="toc-item level-2" href="#doc-1-版本目标与范围">1. 版本目标与范围</a><a class="toc-item level-2" href="#doc-2-功能需求">2. 功能需求</a><a class="toc-item level-3" href="#doc-21-批记录检索">2.1 批记录检索</a><a class="toc-item level-2" href="#doc-3-验收标准">3. 验收标准</a></nav></section>
<main><h1 id="doc-交付中心试点项目-·-版本-v01-prd">交付中心试点项目 · 版本 v0.1 PRD</h1>
<blockquote>
<p>文档类型：PRD（版本级产品需求文档）<br>项目：交付中心试点项目 · 业务单元：主业务单元 · 版本：v0.1 · PRD 文档版本：v1.0<br>状态：草稿 · 导出时间：2026/12/26 22:42<br>工作台导出草稿，未经人工审核不得作为对外承诺。<br>确认记录：本机用户 · 2026/02/03 04:05:06<br>确认内容指纹：cf0477af65530e3b…<br>已接受提示：10 项（prd-w-1、prd-w-2、prd-w-3、prd-w-4、prd-w-5、prd-w-6、prd-w-7、prd-w-8 等）</p>
</blockquote>
<p><strong>目录</strong></p>
<ul>
<li><a href="#%E4%BA%A4%E4%BB%98%E4%B8%AD%E5%BF%83%E8%AF%95%E7%82%B9%E9%A1%B9%E7%9B%AE-%C2%B7-%E7%89%88%E6%9C%AC-v01-prd">交付中心试点项目 · 版本 v0.1 PRD</a><ul>
<li><a href="#1-%E7%89%88%E6%9C%AC%E7%9B%AE%E6%A0%87%E4%B8%8E%E8%8C%83%E5%9B%B4">1. 版本目标与范围</a></li>
<li><a href="#2-%E5%8A%9F%E8%83%BD%E9%9C%80%E6%B1%82">2. 功能需求</a><ul>
<li><a href="#21-%E6%89%B9%E8%AE%B0%E5%BD%95%E6%A3%80%E7%B4%A2">2.1 批记录检索</a></li>
</ul>
</li>
<li><a href="#3-%E9%AA%8C%E6%94%B6%E6%A0%87%E5%87%86">3. 验收标准</a></li>
<li><a href="#%E9%99%84%E5%BD%95%E7%89%88%E6%9C%AC%E5%8E%9F%E5%9E%8B%E6%88%AA%E5%9B%BE">附录：版本原型截图</a><ul>
<li><a href="#%E5%9B%BE-1-%C2%B7-%E6%89%B9%E8%AE%B0%E5%BD%95%E6%A3%80%E7%B4%A2%E4%B8%8E%E5%8F%97%E6%8E%A7%E5%AF%BC%E5%87%BA-%C2%B7-%E6%89%B9%E8%AE%B0%E5%BD%95%E6%A3%80%E7%B4%A2">图 1 · 批记录检索与受控导出 · 批记录检索</a></li>
<li><a href="#%E5%9B%BE-2-%C2%B7-%E6%89%B9%E8%AE%B0%E5%BD%95%E6%A3%80%E7%B4%A2%E4%B8%8E%E5%8F%97%E6%8E%A7%E5%AF%BC%E5%87%BA-%C2%B7-%E5%8F%97%E6%8E%A7%E5%AF%BC%E5%87%BA">图 2 · 批记录检索与受控导出 · 受控导出</a></li>
</ul>
</li>
</ul>
</li>
</ul>
<h2 id="doc-1-版本目标与范围">1. 版本目标与范围</h2>
<p>本期仅调整批记录检索与受控导出。</p>
<ul>
<li><strong>目标</strong>：审核前快速定位批记录</li>
<li>来源：[来源: REQ:r1]</li>
</ul>
<h2 id="doc-2-功能需求">2. 功能需求</h2>
<h3 id="doc-21-批记录检索">2.1 批记录检索</h3>
<ul>
<li>需求编号：REQ-001</li>
<li>优先级：P0</li>
</ul>
<table>
<thead>
<tr>
<th>页面</th>
<th>能力</th>
</tr>
</thead>
<tbody><tr>
<td>检索页</td>
<td>按批号筛选</td>
</tr>
</tbody></table>
<blockquote>
<p>待确认：是否需要导出水印配置？</p>
</blockquote>
<h2 id="doc-3-验收标准">3. 验收标准</h2>
<ol>
<li>可按批号检索</li>
<li>导出需审批并带水印</li>
</ol>
<hr>
<p>结束。</p>
<section class="screenshot-appendix"><h1>附录：版本原型截图</h1><figure><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" alt="批记录检索与受控导出 · 批记录检索" /><figcaption>图 1 · 批记录检索与受控导出 · 批记录检索</figcaption></figure><figure><img src="data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==" alt="批记录检索与受控导出 · 受控导出" /><figcaption>图 2 · 批记录检索与受控导出 · 受控导出</figcaption></figure></section></main>
<div class="hint">本文件由 AI 工作台依据当前版本上下文导出的草稿，未经人工审核不得对外发布。</div>
</body></html>"""

MARKED_GOLDEN = [('Hello world.\n\nSecond para.', '<p>Hello world.</p>\n<p>Second para.</p>\n'),
 ('line one\nline two\nline three', '<p>line one<br>line two<br>line three</p>\n'),
 ('# Title\n\n## Sub **bold** and `code`\n\n### Trailing ###',
  '<h1>Title</h1>\n<h2>Sub <strong>bold</strong> and <code>code</code></h2>\n<h3>Trailing</h3>\n'),
 ('> quote line 1\n> quote line 2\n\n> second',
  '<blockquote>\n<p>quote line 1<br>quote line 2</p>\n</blockquote>\n<blockquote>\n<p>second</p>\n</blockquote>\n'),
 ('- one\n- two\n- three', '<ul>\n<li>one</li>\n<li>two</li>\n<li>three</li>\n</ul>\n'),
 ('- one\n  - nested a\n  - nested b\n- two',
  '<ul>\n<li>one<ul>\n<li>nested a</li>\n<li>nested b</li>\n</ul>\n</li>\n<li>two</li>\n</ul>\n'),
 ('1. one\n2. two\n3. three', '<ol>\n<li>one</li>\n<li>two</li>\n<li>three</li>\n</ol>\n'),
 ('3. three\n4. four', '<ol start="3">\n<li>three</li>\n<li>four</li>\n</ol>\n'),
 ('- one\n\n- two\n\n- three', '<ul>\n<li><p>one</p>\n</li>\n<li><p>two</p>\n</li>\n<li><p>three</p>\n</li>\n</ul>\n'),
 ('- one\n  - nested a\n  - nested b\n- two\n\n1. first\n2. second',
  '<ul>\n'
  '<li>one<ul>\n'
  '<li>nested a</li>\n'
  '<li>nested b</li>\n'
  '</ul>\n'
  '</li>\n'
  '<li>two</li>\n'
  '</ul>\n'
  '<ol>\n'
  '<li>first</li>\n'
  '<li>second</li>\n'
  '</ol>\n'),
 ('| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |',
  '<table>\n'
  '<thead>\n'
  '<tr>\n'
  '<th>A</th>\n'
  '<th>B</th>\n'
  '</tr>\n'
  '</thead>\n'
  '<tbody><tr>\n'
  '<td>1</td>\n'
  '<td>2</td>\n'
  '</tr>\n'
  '<tr>\n'
  '<td>3</td>\n'
  '<td>4</td>\n'
  '</tr>\n'
  '</tbody></table>\n'),
 ('| A | B | C |\n|:---|:---:|---:|\n| one | two | three |',
  '<table>\n'
  '<thead>\n'
  '<tr>\n'
  '<th align="left">A</th>\n'
  '<th align="center">B</th>\n'
  '<th align="right">C</th>\n'
  '</tr>\n'
  '</thead>\n'
  '<tbody><tr>\n'
  '<td align="left">one</td>\n'
  '<td align="center">two</td>\n'
  '<td align="right">three</td>\n'
  '</tr>\n'
  '</tbody></table>\n'),
 ('```json\n{"a": 1}\n```', '<pre><code class="language-json">{&quot;a&quot;: 1}\n</code></pre>\n'),
 ('~~~js\nconst x = 1 < 2;\n~~~', '<pre><code class="language-js">const x = 1 &lt; 2;\n</code></pre>\n'),
 ('    code line 1\n    code line 2', '<pre><code>code line 1\ncode line 2\n</code></pre>\n'),
 ('before\n\n---\n\nafter', '<p>before</p>\n<hr>\n<p>after</p>\n'),
 ('This is **bold** and *italic* and `code` and ~~del~~ and [link](https://example.com "Title").',
  '<p>This is <strong>bold</strong> and <em>italic</em> and <code>code</code> and <del>del</del> and <a '
  'href="https://example.com" title="Title">link</a>.</p>\n'),
 ('![alt text](https://example.com/a.png "Img title")',
  '<p><img src="https://example.com/a.png" alt="alt text" title="Img title"></p>\n'),
 ('<https://example.com> and <me@example.com> and https://example.org/a?b=1&c=2 and www.example.com',
  '<p><a href="https://example.com">https://example.com</a> and <a href="mailto:me@example.com">me@example.com</a> and '
  '<a href="https://example.org/a?b=1&amp;c=2">https://example.org/a?b=1&amp;c=2</a> and <a '
  'href="http://www.example.com">www.example.com</a></p>\n'),
 ('A < B & C > D "quoted" \'single\' &amp; &#39; \\*not em\\*',
  '<p>A &lt; B &amp; C &gt; D &quot;quoted&quot; &#39;single&#39; &amp; &#39; *not em*</p>\n'),
 ('- [ ] todo\n- [x] done',
  '<ul>\n'
  '<li><input disabled="" type="checkbox"> todo</li>\n'
  '<li><input checked="" disabled="" type="checkbox"> done</li>\n'
  '</ul>\n'),
 ('<div class="note">\nraw **html** block\n</div>\n\ntext <span>inline</span> after',
  '<div class="note">\nraw **html** block\n</div><p>text <span>inline</span> after</p>\n'),
 ('Title\n=====\n\nSub\n---', '<h1>Title</h1>\n<h2>Sub</h2>\n'),
 ('line one  \nline two\\\nline three', '<p>line one<br>line two<br>line three</p>\n'),
 ('***both*** and **bold *nested italic*** and _under_ and __dunder__',
  '<p><em><strong>both</strong></em> and <strong>bold <em>nested italic</em></strong> and <em>under</em> and '
  '<strong>dunder</strong></p>\n'),
 ('[ref link][id]\n\n[id]: https://example.com "Ref title"',
  '<p><a href="https://example.com" title="Ref title">ref link</a></p>\n'),
 ('# 交付中心试点项目 · 版本 v0.1 BRP\n'
  '\n'
  '> 文档类型：BRP（版本级业务需求基线）\n'
  '\n'
  '## 1. 背景与问题\n'
  '\n'
  '要 **快速** 找到记录，来源：[来源: REQ:r1]。\n'
  '\n'
  '- 版本目标：可追溯\n'
  '  - 子项一\n'
  '  - 子项二\n'
  '- 另一条\n'
  '\n'
  '### 需求\n'
  '\n'
  '| 需求 | 优先级 |\n'
  '| --- | --- |\n'
  '| 批记录检索 | P0 |\n',
  '<h1>交付中心试点项目 · 版本 v0.1 BRP</h1>\n'
  '<blockquote>\n'
  '<p>文档类型：BRP（版本级业务需求基线）</p>\n'
  '</blockquote>\n'
  '<h2>1. 背景与问题</h2>\n'
  '<p>要 <strong>快速</strong> 找到记录，来源：[来源: REQ:r1]。</p>\n'
  '<ul>\n'
  '<li>版本目标：可追溯<ul>\n'
  '<li>子项一</li>\n'
  '<li>子项二</li>\n'
  '</ul>\n'
  '</li>\n'
  '<li>另一条</li>\n'
  '</ul>\n'
  '<h3>需求</h3>\n'
  '<table>\n'
  '<thead>\n'
  '<tr>\n'
  '<th>需求</th>\n'
  '<th>优先级</th>\n'
  '</tr>\n'
  '</thead>\n'
  '<tbody><tr>\n'
  '<td>批记录检索</td>\n'
  '<td>P0</td>\n'
  '</tr>\n'
  '</tbody></table>\n'),
 ('**bold***', '<p><strong>bold</strong>*</p>\n'),
 ('***both***', '<p><em><strong>both</strong></em></p>\n'),
 ('*a**', '<p><em>a</em>*</p>\n'),
 ('**a*', '<p>*<em>a</em></p>\n'),
 ('a*b**', '<p>a*b**</p>\n'),
 ('**a*b*c**', '<p><strong>a<em>b</em>c</strong></p>\n'),
 ('*a **b** c*', '<p><em>a <strong>b</strong> c</em></p>\n'),
 ('foo_bar_baz', '<p>foo_bar_baz</p>\n'),
 ('__bold__', '<p><strong>bold</strong></p>\n'),
 ('~~del~~ and ~one~ and ~~~three~~~', '<p><del>del</del> and <del>one</del> and ~~~three~~~</p>\n'),
 ('**a __b__ c**', '<p><strong>a <strong>b</strong> c</strong></p>\n'),
 ('**unclosed and *em*', '<p>**unclosed and <em>em</em></p>\n'),
 ('“**加粗**”和（*斜体*）以及 `code` 标点。', '<p>“<strong>加粗</strong>”和（<em>斜体</em>）以及 <code>code</code> 标点。</p>\n'),
 ('**bold**：这里', '<p><strong>bold</strong>：这里</p>\n'),
 ('a ** bold** b', '<p>a ** bold** b</p>\n'),
 ('2*3*4', '<p>2<em>3</em>4</p>\n'),
 ('**bold**\n**next**', '<p><strong>bold</strong><br><strong>next</strong></p>\n'),
 ('- **优先级**：高', '<ul>\n<li><strong>优先级</strong>：高</li>\n</ul>\n'),
 ('A & B &copy; C &#169; &#x1F600; D', '<p>A &amp; B &copy; C © 😀 D</p>\n'),
 ('line with trailing  \nnext', '<p>line with trailing<br>next</p>\n'),
 ('<script>alert(1)</script> and `a < b`', '<script>alert(1)</script> and `a < b`'),
 ('[来源: REQ:r1] and [TODO: 待确认：x]', '<p>[来源: REQ:r1] and [TODO: 待确认：x]</p>\n'),
 ('![a *b* `c`](x.png) and [link *em*](https://x.test/a(b) "T")',
  '<p><img src="x.png" alt="a b c"> and <a href="https://x.test/a(b)" title="T">link <em>em</em></a></p>\n'),
 ('| A | B |\n|---|---|\n| **x** | `y` |',
  '<table>\n'
  '<thead>\n'
  '<tr>\n'
  '<th>A</th>\n'
  '<th>B</th>\n'
  '</tr>\n'
  '</thead>\n'
  '<tbody><tr>\n'
  '<td><strong>x</strong></td>\n'
  '<td><code>y</code></td>\n'
  '</tr>\n'
  '</tbody></table>\n'),
 ('> quote\n> - item\n> - item2\n\nlazy?',
  '<blockquote>\n<p>quote</p>\n<ul>\n<li>item</li>\n<li>item2</li>\n</ul>\n</blockquote>\n<p>lazy?</p>\n'),
 ('**a*b**', '<p><strong>a*b</strong></p>\n'),
 ('**a *b* c**', '<p><strong>a <em>b</em> c</strong></p>\n'),
 ('*a **b***', '<p><em>a <strong>b</strong></em></p>\n'),
 ('***a** b*', '<p><em><strong>a</strong> b</em></p>\n'),
 ('**a **b** c**', '<p><strong>a <strong>b</strong> c</strong></p>\n'),
 ('*a **b** c*', '<p><em>a <strong>b</strong> c</em></p>\n'),
 ('__a _b_ c__', '<p><strong>a <em>b</em> c</strong></p>\n'),
 ('_**a**_', '<p><em><strong>a</strong></em></p>\n'),
 ('a***b***c', '<p>a<em><strong>b</strong></em>c</p>\n'),
 ('****four****', '<p><strong><strong>four</strong></strong></p>\n'),
 ('```\n```', '<pre><code></code></pre>\n'),
 ('```\n\n```', '<pre><code>\n</code></pre>\n'),
 ('```\na\n\n```', '<pre><code>a\n\n</code></pre>\n'),
 ('# H\n\nText', '<h1>H</h1>\n<p>Text</p>\n'),
 ('## H ##', '<h2>H</h2>\n'),
 ('# H#', '<h1>H#</h1>\n'),
 ('- one\n\n  continued\n\n- two', '<ul>\n<li><p>one</p>\n<p>continued</p>\n</li>\n<li><p>two</p>\n</li>\n</ul>\n'),
 ('- one\n\n  second para\n- two', '<ul>\n<li><p>one</p>\n<p>second para</p>\n</li>\n<li><p>two</p>\n</li>\n</ul>\n'),
 ('1. a\n   1. b\n   2. c\n2. d', '<ol>\n<li>a<ol>\n<li>b</li>\n<li>c</li>\n</ol>\n</li>\n<li>d</li>\n</ol>\n'),
 ('- [ ] a\n- [x] b\n\n- [ ] c',
  '<ul>\n'
  '<li><p><input disabled="" type="checkbox"> a</p>\n'
  '</li>\n'
  '<li><p><input checked="" disabled="" type="checkbox"> b</p>\n'
  '</li>\n'
  '<li><p><input disabled="" type="checkbox"> c</p>\n'
  '</li>\n'
  '</ul>\n'),
 ('a | b\n--- | ---\n1 | 2',
  '<table>\n'
  '<thead>\n'
  '<tr>\n'
  '<th>a</th>\n'
  '<th>b</th>\n'
  '</tr>\n'
  '</thead>\n'
  '<tbody><tr>\n'
  '<td>1</td>\n'
  '<td>2</td>\n'
  '</tr>\n'
  '</tbody></table>\n'),
 ('| a | b |\n|---|---|\n|x|',
  '<table>\n'
  '<thead>\n'
  '<tr>\n'
  '<th>a</th>\n'
  '<th>b</th>\n'
  '</tr>\n'
  '</thead>\n'
  '<tbody><tr>\n'
  '<td>x</td>\n'
  '<td></td>\n'
  '</tr>\n'
  '</tbody></table>\n'),
 ('para\n| a | b |\n|---|---|\n|1|2|',
  '<p>para</p>\n'
  '<table>\n'
  '<thead>\n'
  '<tr>\n'
  '<th>a</th>\n'
  '<th>b</th>\n'
  '</tr>\n'
  '</thead>\n'
  '<tbody><tr>\n'
  '<td>1</td>\n'
  '<td>2</td>\n'
  '</tr>\n'
  '</tbody></table>\n'),
 ('- item\n\n      code?\n\n- next',
  '<ul>\n<li><p>item</p>\n<pre><code>code?\n</code></pre>\n</li>\n<li><p>next</p>\n</li>\n</ul>\n'),
 ('** bold**', '<p>** bold**</p>\n'),
 ('a**"q"**b', '<p>a**&quot;q&quot;**b</p>\n')]


class ExportFixture:
    """Temporary workspace + in-memory SQLite mirroring the TS fixture."""

    def __init__(self, confirmations=True, include_brp=True, include_prd=True):
        self.workspace = tempfile.mkdtemp(prefix="doc-export-parity-")
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self._seed(confirmations, include_brp, include_prd)

    def close(self):
        self.conn.close()
        shutil.rmtree(self.workspace, ignore_errors=True)

    def _seed(self, confirmations, include_brp, include_prd):
        c = self.conn
        c.execute(
            "INSERT INTO projects (id, name, short_name, summary, stage, progress, color, current_version_id, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (PROJECT_ID, "交付中心试点项目", "交付试点", "把版本需求整理成 BRP、版本原型和带截图的 PRD。", "执行", 40, "#0b7285", VERSION_ID, NOW, NOW),
        )
        c.execute(
            "INSERT INTO business_units (id, project_id, name, description, owner, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (UNIT_ID, PROJECT_ID, "主业务单元", "默认业务单元", "我", "进行中", NOW),
        )
        c.execute(
            "INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, status, release_status, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (VERSION_ID, PROJECT_ID, UNIT_ID, "v0.1", "今天", "上线前可快速找到批记录并完成受控导出。", "未上线", "未上线", NOW, NOW),
        )
        if include_brp:
            c.execute(
                "INSERT INTO documents (id, project_id, title, type, status, updated_at, size, content, enabled, business_unit_id, version_id, created_at) "
                "VALUES (?, ?, ?, 'BRP', '草稿', ?, ?, ?, 1, ?, ?, ?)",
                ("brp-doc", PROJECT_ID, BRP_TITLE, NOW, "4 KB", BRP_CONTENT, UNIT_ID, VERSION_ID, NOW),
            )
        if include_prd:
            c.execute(
                "INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, screenshots_json, created_at) "
                "VALUES (?, ?, ?, ?, 'v1.0', ?, ?, ?, ?)",
                ("prd-v1", PROJECT_ID, VERSION_ID, PRD_TITLE, NOW, json.dumps(PRD_SECTIONS, ensure_ascii=False), json.dumps(PRD_SHOTS, ensure_ascii=False), NOW),
            )
            shot_dir = Path(self.workspace) / "files" / "prd-screenshots"
            shot_dir.mkdir(parents=True, exist_ok=True)
            (shot_dir / "search.png").write_bytes(PNG_BYTES)
            (shot_dir / "export.jpg").write_bytes(JPG_BYTES)
        if confirmations:
            if include_brp:
                brp = dict(BRP_CONFIRMATION)
                brp["digest"] = de.delivery_spec.delivery_artifact_digest(c, PROJECT_ID, VERSION_ID, "brp")
                c.execute(
                    "INSERT INTO settings (key, value) VALUES (?, ?)",
                    (f"delivery_confirmation:{PROJECT_ID}:{VERSION_ID}:brp", json.dumps(brp, ensure_ascii=False)),
                )
            if include_prd:
                prd = dict(PRD_CONFIRMATION)
                prd["digest"] = de.delivery_spec.delivery_artifact_digest(c, PROJECT_ID, VERSION_ID, "prd")
                c.execute(
                    "INSERT INTO settings (key, value) VALUES (?, ?)",
                    (f"delivery_confirmation:{PROJECT_ID}:{VERSION_ID}:prd", json.dumps(prd, ensure_ascii=False)),
                )
        c.commit()


def _build_case(fixture: ExportFixture, name: str):
    """Rebuild one golden scenario via the same public API a sidecar would use."""
    db = fixture.conn
    now = GOLDEN_CASES["brp_draft"]["generatedAt"]
    if name in ("brp_unconfirmed", "brp_draft"):
        return de.build_export_content(db, PROJECT_ID, VERSION_ID, "brp", now=now)
    if name == "brp_confirmed":
        return de.build_export_content(db, PROJECT_ID, VERSION_ID, "brp", status_override="已确认基线", now=now)
    if name == "prd_unconfirmed_with_shots":
        return de.build_export_content(db, PROJECT_ID, VERSION_ID, "prd", workspace_path=fixture.workspace, now=now)
    if name == "prd_draft_no_shots":
        return de.build_export_content(db, PROJECT_ID, VERSION_ID, "prd", screenshots=[], now=now)
    if name == "prd_draft_with_shots":
        return de.build_export_content(db, PROJECT_ID, VERSION_ID, "prd", workspace_path=fixture.workspace, now=now)
    if name == "prd_confirmed_with_shots":
        return de.build_export_content(
            db, PROJECT_ID, VERSION_ID, "prd", status_override="已确认基线", workspace_path=fixture.workspace, now=now
        )
    raise AssertionError(f"unknown golden case: {name}")


def _sha(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


class BuildExportContentParityTests(unittest.TestCase):
    def setUp(self):
        self.confirmed = ExportFixture(confirmations=True)
        self.unconfirmed = ExportFixture(confirmations=False)

    def tearDown(self):
        self.confirmed.close()
        self.unconfirmed.close()

    def test_canonical_markdown_and_html_match_typescript_goldens(self):
        self.assertEqual(set(GOLDEN_CASES), {
            "brp_unconfirmed", "prd_unconfirmed_with_shots", "brp_draft", "brp_confirmed",
            "prd_draft_no_shots", "prd_draft_with_shots", "prd_confirmed_with_shots",
        })
        for name, expected in GOLDEN_CASES.items():
            fixture = self.unconfirmed if name in ("brp_unconfirmed", "prd_unconfirmed_with_shots") else self.confirmed
            doc = _build_case(fixture, name)
            with self.subTest(case=name):
                # Entire canonical Markdown must equal the TS output character for character.
                self.assertEqual(doc.markdown, expected["markdown"])
                self.assertEqual(_sha(doc.markdown), expected["markdownSha256"])
                self.assertEqual(doc.kind, "brp" if name.startswith("brp") else "prd")
                self.assertEqual(doc.title, expected["title"])
                self.assertEqual(doc.projectName, expected["projectName"])
                self.assertEqual(doc.unitName, expected["unitName"])
                self.assertEqual(doc.versionLabel, expected["versionLabel"])
                self.assertEqual(doc.documentVersion, expected["documentVersion"])
                self.assertEqual(doc.status, expected["status"])
                self.assertEqual(doc.generatedAt, expected["generatedAt"])
                self.assertEqual(doc.screenshotsMarkdown, expected["screenshotsMarkdown"])
                self.assertEqual(
                    [{"title": s.title, "kind": s.kind, "dataBase64": s.dataBase64} for s in doc.screenshots],
                    expected["screenshots"],
                )
                # HTML parity is asserted via the complete TS digest for every scenario.
                html = de.render_export_html(doc)
                self.assertEqual(_sha(html), expected["htmlSha256"])
                self.assertEqual(de.markdown_for_document(doc), expected["markdown"])

    def test_full_prd_html_matches_typescript_byte_for_byte(self):
        doc = _build_case(self.confirmed, "prd_draft_with_shots")
        html = de.render_export_html(doc)
        self.assertEqual(html, GOLDEN_SAMPLE_PRD_HTML)
        self.assertTrue(html.startswith('<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>'))
        self.assertIn('id="doc-1-版本目标与范围"', html)
        self.assertIn('href="#doc-21-批记录检索"', html)
        self.assertIn('class="screenshot-appendix"', html)
        self.assertIn('alt="批记录检索与受控导出 · 批记录检索"', html)
        self.assertIn("data:image/png;base64,", html)
        self.assertIn("data:image/jpeg;base64,", html)
        self.assertNotIn("<script", html)

    def test_markdown_for_document_and_mapping_access(self):
        doc = _build_case(self.confirmed, "prd_draft_with_shots")
        self.assertEqual(de.markdown_for_document(doc), doc.markdown)
        self.assertEqual(de.markdown_for_document({"markdown": "x"}), "x")
        self.assertEqual(de.markdown_for_document({}), "")
        as_dict = doc.to_dict()
        self.assertEqual(as_dict["markdown"], doc.markdown)
        self.assertEqual(as_dict["screenshots"][0]["data"], doc.screenshots[0].dataBase64)
        self.assertEqual(doc["kind"], "prd")
        self.assertEqual(doc.get("missing", "fallback"), "fallback")
        # Mapping form (as it would arrive over JSON) renders the same HTML.
        self.assertEqual(de.render_export_html(as_dict), de.render_export_html(doc))


class ScreenshotTests(unittest.TestCase):
    def setUp(self):
        self.fixture = ExportFixture(confirmations=True)

    def tearDown(self):
        self.fixture.close()

    def _loaded(self):
        return de.load_prd_screenshot_images(self.fixture.conn, PROJECT_ID, VERSION_ID, self.fixture.workspace)

    def test_db_loading_matches_ipc_readPrdExportImages(self):
        images = self._loaded()
        self.assertEqual(len(images), 2)
        self.assertEqual(images[0], de.ExportImage("批记录检索与受控导出 · 批记录检索", PNG_BYTES, "png"))
        self.assertEqual(images[1], de.ExportImage("批记录检索与受控导出 · 受控导出", JPG_BYTES, "jpg"))
        self.assertEqual(images[0].dataBase64, "iVBORw0KGgoAAAANSUhEUg==")
        self.assertEqual(images[1].dataBase64, "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==")

    def test_screenshot_metadata_bytes_base64_and_data_url_match_db_loaded(self):
        expected = GOLDEN_CASES["prd_draft_with_shots"]
        png_b64 = base64.b64encode(PNG_BYTES).decode("ascii")
        jpg_b64 = base64.b64encode(JPG_BYTES).decode("ascii")
        title_1, title_2 = "批记录检索与受控导出 · 批记录检索", "批记录检索与受控导出 · 受控导出"
        variants = [
            # bytes data, base64 string data
            [
                {"title": title_1, "kind": "png", "data": PNG_BYTES},
                {"title": title_2, "kind": "jpg", "data": jpg_b64},
            ],
            # data URL (kind inferred from the mime) + dataBase64 with 'jpeg' alias
            [
                {"title": title_1, "dataUrl": "data:image/png;base64," + png_b64},
                {"title": title_2, "kind": "jpeg", "dataBase64": jpg_b64},
            ],
            # typed ExportImage values
            [
                de.ExportImage(title_1, PNG_BYTES, "png"),
                de.ExportImage(title_2, JPG_BYTES, "jpg"),
            ],
        ]
        for variant in variants:
            with self.subTest(variant=type(variant[0]).__name__):
                doc = de.build_export_content(
                    self.fixture.conn, PROJECT_ID, VERSION_ID, "prd", screenshots=variant,
                    now=expected["generatedAt"],
                )
                self.assertEqual(doc.markdown, expected["markdown"])
                self.assertEqual(_sha(doc.markdown), expected["markdownSha256"])
                self.assertEqual(_sha(de.render_export_html(doc)), expected["htmlSha256"])
                self.assertEqual([s.title for s in doc.screenshots], [title_1, title_2])
                self.assertEqual([s.kind for s in doc.screenshots], ["png", "jpg"])

    def test_explicit_empty_screenshots_and_brp_have_no_appendix(self):
        no_shots = GOLDEN_CASES["prd_draft_no_shots"]
        doc = de.build_export_content(
            self.fixture.conn, PROJECT_ID, VERSION_ID, "prd", screenshots=[], now=no_shots["generatedAt"]
        )
        self.assertEqual(doc.markdown, no_shots["markdown"])
        self.assertEqual(doc.screenshots, [])
        self.assertEqual(doc.screenshotsMarkdown, "")
        self.assertNotIn("附录：版本原型截图", doc.markdown)

        brp_golden = GOLDEN_CASES["brp_draft"]
        brp = de.build_export_content(
            self.fixture.conn, PROJECT_ID, VERSION_ID, "brp",
            screenshots=[{"title": "ignored", "kind": "png", "data": PNG_BYTES}],
            now=brp_golden["generatedAt"],
        )
        self.assertEqual(brp.markdown, brp_golden["markdown"])
        self.assertEqual(brp.screenshotsMarkdown, "")
        self.assertNotIn("附录：版本原型截图", brp.markdown)

    def test_db_screenshot_loading_skips_missing_and_escaping_paths(self):
        outside = Path(self.fixture.workspace).parent / f"doc-export-outside-{os.getpid()}.png"
        outside.write_bytes(PNG_BYTES)
        try:
            shots = [
                {"id": "s-out", "requirementTitle": "逃离", "screenTitle": "越界", "filePath": "../" + outside.name},
                {"id": "s-abs", "requirementTitle": "绝对", "screenTitle": "越界", "filePath": str(outside)},
                {"id": "s-missing", "requirementTitle": "缺失", "screenTitle": "已删除", "filePath": "files/prd-screenshots/missing.jpg"},
                {"id": "s-ok", "requirementTitle": "批记录检索与受控导出", "screenTitle": "批记录检索", "filePath": "files/prd-screenshots/search.png"},
            ]
            self.fixture.conn.execute(
                "UPDATE prd_documents SET screenshots_json = ? WHERE project_id = ? AND version_id = ?",
                (json.dumps(shots, ensure_ascii=False), PROJECT_ID, VERSION_ID),
            )
            self.fixture.conn.commit()
            images = self._loaded()
            self.assertEqual(len(images), 1)
            self.assertEqual(images[0].title, "批记录检索与受控导出 · 批记录检索")
            self.assertEqual(images[0].data, PNG_BYTES)
            # Without a workspace root the relative file path cannot be resolved safely.
            self.assertEqual(de.load_prd_screenshot_images(self.fixture.conn, PROJECT_ID, VERSION_ID, ""), [])
            # Unknown PRD / project yields no images.
            self.assertEqual(de.load_prd_screenshot_images(self.fixture.conn, "nope", VERSION_ID, self.fixture.workspace), [])
        finally:
            try:
                outside.unlink()
            except FileNotFoundError:
                pass

    def test_html_escapes_screenshot_title_and_uses_mime(self):
        image_1 = de.ExportImage('图 <A> & "B"', PNG_BYTES, "png")
        image_2 = de.ExportImage("O'Reilly", JPG_BYTES, "jpg")
        doc = de.ExportDocumentContent(
            kind="prd", title='标题 <&">', projectName="P&Q", unitName="U", versionLabel="v1",
            documentVersion="1.0", status="草稿", generatedAt="2026/01/01 08:00",
            markdown="# 标题 <&>\n\n正文 **加粗**\n", screenshots=[image_1, image_2], screenshotsMarkdown="",
        )
        html = de.render_export_html(doc)
        self.assertIn('<title>标题 &lt;&amp;&quot;&gt;</title>', html)
        self.assertIn('alt="图 &lt;A&gt; &amp; &quot;B&quot;"', html)
        self.assertIn('<figcaption>图 1 · 图 &lt;A&gt; &amp; &quot;B&quot;</figcaption>', html)
        self.assertIn('<figcaption>图 2 · O&#39;Reilly</figcaption>', html)
        self.assertIn('data:image/png;base64,' + image_1.dataBase64, html)
        self.assertIn('data:image/jpeg;base64,' + image_2.dataBase64, html)
        self.assertIn("草稿 · 仅供评审，不构成正式承诺", html)
        self.assertIn("本文件由 AI 工作台依据当前版本上下文导出的草稿", html)


class ConfirmationAndErrorTests(unittest.TestCase):
    def test_stale_confirmation_is_ignored_and_unconfirmed_has_no_evidence(self):
        fx = ExportFixture(confirmations=False)
        try:
            doc = _build_case(fx, "brp_unconfirmed")
            self.assertNotIn("确认记录：", doc.markdown)
            self.assertNotIn("确认内容指纹：", doc.markdown)
            self.assertNotIn("语义审查：", doc.markdown)
            self.assertEqual(doc.markdown, GOLDEN_CASES["brp_unconfirmed"]["markdown"])
        finally:
            fx.close()

        fx = ExportFixture(confirmations=True)
        try:
            key = f"delivery_confirmation:{PROJECT_ID}:{VERSION_ID}:brp"
            stored = json.loads(fx.conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()["value"])
            stored["digest"] = "0" * 64
            fx.conn.execute("UPDATE settings SET value = ? WHERE key = ?", (json.dumps(stored, ensure_ascii=False), key))
            fx.conn.commit()
            doc = de.build_export_content(fx.conn, PROJECT_ID, VERSION_ID, "brp", now=GOLDEN_CASES["brp_draft"]["generatedAt"])
            self.assertNotIn("确认记录：", doc.markdown)
            self.assertIn("状态：草稿", doc.markdown)
            self.assertEqual(doc.markdown, GOLDEN_CASES["brp_unconfirmed"]["markdown"])
            # The PRD confirmation is still valid and still contributes evidence.
            prd = de.build_export_content(
                fx.conn, PROJECT_ID, VERSION_ID, "prd", screenshots=[],
                now=GOLDEN_CASES["prd_draft_no_shots"]["generatedAt"],
            )
            self.assertIn("确认记录：本机用户 · 2026/02/03 04:05:06", prd.markdown)
            self.assertIn("已接受提示：10 项（prd-w-1、", prd.markdown)
        finally:
            fx.close()

    def test_missing_documents_and_invalid_ids_raise_exact_messages(self):
        fx = ExportFixture(confirmations=False)
        try:
            with self.assertRaisesRegex(ValueError, "项目不存在"):
                de.build_export_content(fx.conn, "nope", VERSION_ID, "brp")
            with self.assertRaisesRegex(ValueError, "版本不存在"):
                de.build_export_content(fx.conn, PROJECT_ID, "nope", "brp")
            fx.conn.execute("DELETE FROM documents")
            fx.conn.execute("DELETE FROM prd_documents")
            fx.conn.commit()
            with self.assertRaisesRegex(ValueError, "当前版本还没有 BRP 可导出"):
                de.build_export_content(fx.conn, PROJECT_ID, VERSION_ID, "brp")
            with self.assertRaisesRegex(ValueError, "当前版本还没有 PRD 可导出"):
                de.build_export_content(fx.conn, PROJECT_ID, VERSION_ID, "prd")
        finally:
            fx.close()


class FormattingHelperTests(unittest.TestCase):
    def test_time_formatters(self):
        self.assertEqual(de.format_export_time(datetime(2026, 1, 1, 8, 5)), "2026/01/01 08:05")
        self.assertEqual(de.format_export_time("2026-01-01T08:05:00"), "2026/01/01 08:05")
        self.assertEqual(de.format_export_time("2026/01/01 08:05"), "2026/01/01 08:05")
        # Aware datetimes are rendered in the host's local timezone (like Intl).
        aware = datetime(2026, 1, 1, 0, 0, tzinfo=timezone.utc)
        self.assertEqual(de.format_export_time(aware), aware.astimezone().strftime("%Y/%m/%d %H:%M"))
        self.assertEqual(de.format_evidence_time("2026-01-01T00:00:00"), "2026/01/01 00:00:00")
        self.assertEqual(de.format_evidence_time(""), "—")
        self.assertEqual(de.format_evidence_time(None), "—")
        self.assertEqual(de.format_evidence_time("not-a-date"), "not-a-date")

    def test_heading_extraction_and_toc_helpers(self):
        markdown = "# 版本 PRD\n\n## 1. 目标与范围\n\n### 1.1 目标\n\n### 1.1 目标\n\n```\n## 代码里的标题不是目录\n```"
        headings = de.extract_markdown_headings(markdown, "doc-")
        self.assertEqual(
            [h["id"] for h in headings],
            ["doc-版本-prd", "doc-1-目标与范围", "doc-11-目标", "doc-11-目标-2"],
        )
        self.assertEqual(headings[0], {"id": "doc-版本-prd", "text": "版本 PRD", "level": 1})
        self.assertEqual(
            de._build_markdown_toc(markdown),
            "- [版本 PRD](#版本-prd)\n  - [1. 目标与范围](#1-目标与范围)\n"
            "    - [1.1 目标](#11-目标)\n    - [1.1 目标](#11-目标-2)",
        )
        self.assertEqual(
            de._with_markdown_toc("# T\n\n> m\n\n正文"),
            "# T\n\n> m\n\n\n**目录**\n\n- [T](#t)\n\n正文",
        )
        self.assertEqual(de._with_markdown_toc("没有标题的正文"), "没有标题的正文")
        self.assertEqual(de.extract_markdown_headings("# 标题\n\n#### 四级\n\n##### 五级", "", 4)[1]["text"], "四级")

    def test_marked_golden_html_samples(self):
        self.assertGreaterEqual(len(MARKED_GOLDEN), 70)
        for markdown, expected_html in MARKED_GOLDEN:
            with self.subTest(markdown=markdown[:40]):
                self.assertEqual(de.parse_markdown_html(markdown), expected_html)


if __name__ == "__main__":
    unittest.main()
