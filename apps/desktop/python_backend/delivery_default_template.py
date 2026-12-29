"""System-initialized BRP / PRD delivery template (structure and format only).

The initialized format follows the standard PRD layout:

    一、适用范围
    二、业务背景
    三、限制条件
    四、需求实现
        1. 整体流程图
        2. 功能性需求（按功能模块展开：功能流程图 / 功能需求描述 / 优先级 / 功能属性说明）
        3. 非功能性需求（可选）
        4. 安全需求（可选）
        5. 标准规范需求（可选）
        6. 接口需求
        7. 其他要求（可选）

Only headings, ordering, required/optional flags, generic table columns and
format constraints are initialized.  No business content, screenshots or source
documents are copied from any example PRD.  Projects may import their own
template to override this one, and may refine the default via the template
optimization flow.
"""
from __future__ import annotations

from typing import Any, Mapping

DEFAULT_DELIVERY_TEMPLATE_ID = "builtin:delivery-template"
DEFAULT_DELIVERY_TEMPLATE_NAME = "系统初始化模板"
DEFAULT_DELIVERY_TEMPLATE_VERSION = 1
DEFAULT_DELIVERY_TEMPLATE_UPDATED_AT = "2026-12-29T00:00:00.000Z"

# Top-level chapters (required).  BRP shares the same format while remaining
# pure text (no screenshots / images / page details).
DEFAULT_SECTIONS = (
    ("适用范围", "适用范围", True),
    ("业务背景", "业务背景", True),
    ("限制条件", "限制条件", True),
    ("需求实现", "需求实现", True),
)

# Sub-structure shown to the model.  ``label`` marks the generic sub-sections
# that deterministic validation nudges (warning) the draft to contain.
DEFAULT_OUTLINE = (
    {"level": 3, "title": "1. 整体流程图", "required": True, "label": "整体流程图"},
    {"level": 4, "title": "1.1 功能说明", "required": True},
    {"level": 4, "title": "1.2 业务流程图", "required": True},
    {"level": 4, "title": "1.3 各类型流程说明", "required": True},
    {"level": 3, "title": "2. 功能性需求", "required": True, "label": "功能性需求"},
    {"level": 4, "title": "2.1 <功能模块>", "required": True},
    {"level": 5, "title": "2.1.1 功能流程图", "required": True, "label": "功能流程图"},
    {"level": 5, "title": "2.1.2 功能需求描述", "required": True, "label": "功能需求描述"},
    {"level": 5, "title": "2.1.3 优先级", "required": True, "label": "优先级"},
    {"level": 5, "title": "2.1.4 功能属性说明", "required": True, "label": "功能属性说明"},
    {"level": 3, "title": "3. 非功能性需求（可选）", "required": False},
    {"level": 4, "title": "3.1 可靠性", "required": False},
    {"level": 4, "title": "3.2 性能要求", "required": False},
    {"level": 4, "title": "3.3 易用性", "required": False},
    {"level": 3, "title": "4. 安全需求（可选）", "required": False},
    {"level": 3, "title": "5. 标准规范需求（可选）", "required": False},
    {"level": 3, "title": "6. 接口需求", "required": True, "label": "接口需求"},
    {"level": 4, "title": "6.1 硬件接口", "required": True},
    {"level": 4, "title": "6.2 软件接口", "required": True},
    {"level": 3, "title": "7. 其他要求（可选）", "required": False},
)

# Generic table column layouts observed in the format.  Only column structure
# is kept; values/examples are not.
DEFAULT_TABLE_HEADERS = (
    ("功能点", "优先级", "说明"),
    ("查询条件", "控件", "匹配方式", "说明"),
    ("列表字段", "说明"),
    ("操作按钮", "位置", "可用条件 / 说明"),
    ("配置项", "取值", "说明"),
    ("字段", "口径"),
    ("校验项", "规则", "不通过时"),
    ("状态", "可执行操作", "流转"),
    ("规则", "说明"),
    ("指标", "口径"),
    ("接口", "说明"),
)


def build_default_delivery_template() -> dict[str, Any]:
    """Return a fresh copy of the initialized PRD/BRP template record."""
    return {
        "id": DEFAULT_DELIVERY_TEMPLATE_ID,
        "projectId": "",
        "kind": "prd",
        "name": DEFAULT_DELIVERY_TEMPLATE_NAME,
        "version": DEFAULT_DELIVERY_TEMPLATE_VERSION,
        "status": "active",
        "sourceFileName": "系统初始化模板",
        "sourceFormat": "builtin",
        "sections": [
            {"title": title, "normalized": normalized, "level": 2, "required": required}
            for title, normalized, required in DEFAULT_SECTIONS
        ],
        "tableHeaders": [list(row) for row in DEFAULT_TABLE_HEADERS],
        "terminology": [],
        "styleRefPath": "",
        "createdAt": DEFAULT_DELIVERY_TEMPLATE_UPDATED_AT,
        "updatedAt": DEFAULT_DELIVERY_TEMPLATE_UPDATED_AT,
        "optimization": None,
        "outline": [dict(item) for item in DEFAULT_OUTLINE],
    }


def is_default_delivery_template(template: Any) -> bool:
    """Whether ``template`` is the initialized template or its BRP projection."""
    if not isinstance(template, Mapping):
        return False
    template_id = str(template.get("id") or "")
    return template_id == DEFAULT_DELIVERY_TEMPLATE_ID or template_id.startswith(
        DEFAULT_DELIVERY_TEMPLATE_ID + ":"
    )
