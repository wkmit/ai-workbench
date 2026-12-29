"""Deterministic interactive prototype generator ported from prototypeGenerator.ts.

The large CSS/browser-runtime payload lives in prototype_template.html so the
Python runtime emits the same interactive prototype without Node.js.
"""
import datetime
import json
import pathlib
import re

from project_intelligence import iso_now
from prototype_refinement import refine_prototype_design

_TEMPLATE = (pathlib.Path(__file__).with_name("prototype_template.html")).read_text(encoding="utf-8")

FIXED_TITLES = {
    "login": "登录", "menu": "菜单管理", "permission": "权限配置", "role": "角色管理",
    "profile": "个人中心", "scope": "数据范围",
}

PERMISSION_TREE = [
    {"id": "menu", "title": "菜单管理", "children": [
        {"id": "menu:view", "title": "查看菜单"}, {"id": "menu:add", "title": "新增菜单"},
        {"id": "menu:edit", "title": "编辑菜单"}, {"id": "menu:delete", "title": "删除菜单"},
    ]},
    {"id": "role", "title": "角色管理", "children": [
        {"id": "role:view", "title": "查看角色"}, {"id": "role:edit", "title": "编辑角色"},
        {"id": "role:auth", "title": "分配权限"},
    ]},
    {"id": "profile", "title": "个人中心", "children": [
        {"id": "profile:view", "title": "查看资料"}, {"id": "profile:edit", "title": "修改资料"},
    ]},
]

PERMISSION_ROWS = [
    {"id": "menu:view", "name": "查看菜单", "levelKey": "menu", "level": "菜单可见性", "perm": "system:menu:view", "api": "GET /api/menus"},
    {"id": "menu:add", "name": "新增菜单", "levelKey": "button", "level": "按钮操作", "perm": "system:menu:add", "api": "POST /api/menus"},
    {"id": "menu:edit", "name": "编辑菜单", "levelKey": "button", "level": "按钮操作", "perm": "system:menu:edit", "api": "PUT /api/menus/:id"},
    {"id": "menu:delete", "name": "删除菜单", "levelKey": "button", "level": "按钮操作", "perm": "system:menu:delete", "api": "DELETE /api/menus/:id"},
    {"id": "role:view", "name": "查看角色", "levelKey": "menu", "level": "菜单可见性", "perm": "system:role:view", "api": "GET /api/roles"},
    {"id": "role:edit", "name": "编辑角色", "levelKey": "button", "level": "按钮操作", "perm": "system:role:edit", "api": "PUT /api/roles/:id"},
    {"id": "role:auth", "name": "分配权限", "levelKey": "button", "level": "按钮操作", "perm": "system:role:auth", "api": "POST /api/roles/:id/permissions"},
    {"id": "profile:view", "name": "查看资料", "levelKey": "menu", "level": "菜单可见性", "perm": "system:profile:view", "api": "GET /api/profile"},
    {"id": "profile:edit", "name": "修改资料", "levelKey": "button", "level": "按钮操作", "perm": "system:profile:edit", "api": "PUT /api/profile"},
    {"id": "api:menus:list", "name": "菜单列表接口", "levelKey": "api", "level": "接口鉴权", "perm": "GET /api/menus", "api": "GET /api/menus"},
    {"id": "api:roles:save", "name": "角色保存接口", "levelKey": "api", "level": "接口鉴权", "perm": "POST /api/roles", "api": "POST /api/roles"},
    {"id": "api:profile:save", "name": "资料保存接口", "levelKey": "api", "level": "接口鉴权", "perm": "PUT /api/profile", "api": "PUT /api/profile"},
]

DEFAULT_ROLE_PERMISSIONS = {
    "SUPER_ADMIN": [
        "menu:view", "menu:add", "menu:edit", "menu:delete", "role:view", "role:edit", "role:auth",
        "profile:view", "profile:edit", "api:menus:list", "api:roles:save", "api:profile:save",
    ],
    "OPS_ADMIN": ["menu:view", "menu:add", "menu:edit", "role:view", "profile:view", "profile:edit", "api:menus:list"],
    "VIEWER": ["menu:view", "role:view", "profile:view"],
}


def _build_flows(detail):
    flows = detail.get("designFlows") or []
    if not flows:
        flows = [item.strip() for item in re.split(r"→|\r?\n", detail.get("designFlow") or "") if item.strip()]
    if flows:
        return flows
    return [point.get("title") for point in detail.get("points") or [] if point.get("title")]


def _split_flow_step(step):
    match = re.match(r"^([^：:]{1,40})[：:]([\s\S]+)$", (step or "").strip())
    if match and match.group(2).strip():
        return {"title": match.group(1).strip(), "detail": match.group(2).strip()}
    return {"title": (step or "").strip(), "detail": ""}


def _classify_screen(title):
    value = (title or "").strip()
    if not value:
        return "skip"
    if re.search(r"测试|验收|回归|联调", value):
        return "skip"
    if re.match(r"^(选择|筛选)", value):
        return "skip"
    if re.search(r"登录|登陆|会话|认证|登出|超时", value):
        return "login"
    if re.search(r"个人中心|个人资料|账号资料|资料修改|修改密码|改密", value):
        return "profile"
    if re.search(r"角色", value):
        return "role"
    if re.search(r"权限|鉴权|授权|访问控制", value):
        return "permission"
    if re.search(r"菜单|导航", value):
        return "menu"
    if re.search(r"数据范围|数据权限|范围预留", value):
        return "scope"
    if re.search(r"审批|审核|评审", value):
        return "approval"
    if re.search(r"导出|下载|报表|结果", value):
        return "export"
    if re.search(r"看板|总览|首页|概览|统计", value):
        return "dashboard"
    if re.search(r"设置|配置", value):
        return "settings"
    if re.search(r"检索|查询|搜索|列表|清单|明细|详情|配车|分配|调度|调拨|发运|出库|入库|盘点|对账|结算|变更|调整|取消|转订单|跟踪", value):
        return "list"
    if re.search(r"提交|申请|录入|表单|新增|编辑|填写", value):
        return "form"
    return "generic"


def _clean_title(raw):
    return re.sub(r"[（(].*?[）)]", "", raw or "").strip()


_BUSINESS_STATUS_DONE = ("已确认", "已通过", "已完成", "已发布", "已审核")
_BUSINESS_STATUS_REJECT = ("已驳回", "已拒绝", "已退回", "已取消")
_LIST_EDITABLE_STATUSES = ["待处理", "待确认", "待审批", "已保存", "草稿", "已退回", "已驳回", "已拒绝"]


def _text(value, limit=260):
    return re.sub(r"\s+", " ", str(value or "")).strip()[:limit]


def _screen_group(screen):
    kind = (screen or {}).get("type")
    if kind == "login":
        return "认证"
    if kind == "dashboard":
        return "总览"
    if kind in ("menu", "role", "permission", "scope"):
        return "系统管理"
    if kind == "profile":
        return "个人与设置"
    return "业务办理"


def _approval_status(status):
    value = str(status or "")
    if any(word in value for word in _BUSINESS_STATUS_DONE):
        return "已通过"
    if any(word in value for word in _BUSINESS_STATUS_REJECT):
        return "已驳回"
    return "待审批"


def _point_rows(detail, screen_id, status_map=None):
    title = detail.get("title") or ""
    summary = _text(detail.get("summary") or "")
    priority = detail.get("priority") or ""
    base_code = detail.get("requirementNo") or detail.get("id") or "REQ-001"
    today = datetime.date.today().isoformat()
    points = detail.get("points") or []
    source = points if points else [{"title": title, "detail": summary, "status": detail.get("designStatus") or "待确认"}]
    rows = []
    for index, point in enumerate(source):
        status = point.get("status") or detail.get("designStatus") or "待确认"
        if status_map:
            status = status_map(status)
        code = f"{base_code}-{index + 1:02d}" if len(source) > 1 else str(base_code)
        rows.append({
            "id": f"row-{screen_id}-{index + 1}",
            "code": code,
            "name": point.get("title") or title,
            "detail": _text(point.get("detail") or summary),
            "priority": priority,
            "status": status,
            "owner": "当前用户",
            "updatedAt": today,
        })
    return rows


def _drawer_config(detail, title, save_label="保存"):
    points = detail.get("points") or []
    point_rows = [
        {
            "title": point.get("title") or "",
            "detail": _text(point.get("detail") or ""),
            "status": point.get("status") or "待确认",
        }
        for point in points
    ] or [{
        "title": title,
        "detail": _text(detail.get("summary") or ""),
        "status": detail.get("designStatus") or "待确认",
    }]
    impacts = detail.get("designImpacts") or []
    impact_text = "；".join(
        f"{item.get('dimension') or ''}：{item.get('detail') or ''}（{item.get('status') or ''}）"
        for item in impacts if item.get("detail")
    )
    flows = detail.get("designFlows") or []
    flow_text = " → ".join(str(step) for step in flows if step) or str(detail.get("designFlow") or "")
    texts = []
    if detail.get("designLogic"):
        texts.append({"title": "业务规则与口径", "body": _text(detail.get("designLogic"), 400)})
    if flow_text:
        texts.append({"title": "业务流程", "body": _text(flow_text, 400)})
    if impact_text:
        texts.append({"title": "影响与边界", "body": _text(impact_text, 400)})
    records = []
    for item in detail.get("history") or []:
        if not isinstance(item, dict):
            continue
        records.append({
            "time": _text(item.get("createdAt") or "", 40),
            "actor": "系统",
            "action": _text(item.get("kind") or "", 40),
            "note": _text(item.get("content") or "", 140),
        })
    if not records:
        records.append({
            "time": datetime.date.today().isoformat(),
            "actor": "当前用户",
            "action": "生成原型",
            "note": f"基于需求「{title}」生成页面与业务数据",
        })
    return {
        "title": title,
        "saveLabel": save_label,
        "fields": [
            {"key": "code", "label": "编号", "readonly": True},
            {"key": "name", "label": "名称", "type": "input", "editable": True, "required": True},
            {"key": "priority", "label": "优先级", "type": "select", "editable": True, "options": ["P0", "P1", "P2", "P3"]},
            {"key": "owner", "label": "负责人", "type": "input", "editable": True},
            {"key": "status", "label": "状态", "readonly": True},
            {"key": "updatedAt", "label": "更新时间", "readonly": True},
            {"key": "detail", "label": "说明", "type": "textarea", "editable": True, "span": 2},
        ],
        "tables": [{
            "key": "points",
            "title": "需求点 / 业务明细",
            "columns": [
                {"key": "title", "label": "需求点", "editable": True, "required": True},
                {"key": "detail", "label": "说明", "editable": True},
                {"key": "status", "label": "状态", "type": "readonly"},
            ],
            "rows": point_rows,
            "editable": True,
            "addable": True,
        }],
        "texts": texts,
        "records": records,
    }


def build_page_config(screen, detail, version_label=""):
    """Derive a business page model (filters / columns / rows / actions / drawer) from a requirement."""
    screen_type = screen.get("type") or "generic"
    title = detail.get("title") or screen.get("title") or ""
    summary = _text(detail.get("summary") or "")
    points = detail.get("points") or []
    if screen_type == "dashboard":
        done = sum(1 for point in points if any(word in str(point.get("status") or "") for word in _BUSINESS_STATUS_DONE))
        rows = _point_rows(detail, screen.get("id") or "screen")
        stats = [
            {"label": "版本", "value": version_label or detail.get("versionLabel") or "—"},
            {"label": "需求点", "value": str(len(points))},
            {"label": "已确认", "value": str(done)},
            {"label": "待确认", "value": str(max(0, len(points) - done))},
            {"label": "优先级", "value": detail.get("priority") or "—"},
        ]
        return {
            "kind": "dashboard",
            "subtitle": summary or "查看关键指标与快捷入口",
            "stats": stats,
            "columns": [
                {"key": "code", "label": "编号"},
                {"key": "name", "label": "事项"},
                {"key": "status", "label": "状态"},
                {"key": "updatedAt", "label": "更新时间"},
            ],
            "rows": rows,
        }
    if screen_type == "form":
        fields = [
            {"key": "name", "label": "名称", "type": "input", "value": title, "required": True, "span": 2},
            {"key": "summary", "label": "需求说明", "type": "textarea", "value": summary, "span": 2, "rows": 3},
            {"key": "priority", "label": "优先级", "type": "select", "value": detail.get("priority") or "P1", "options": ["P0", "P1", "P2", "P3"]},
            {"key": "owner", "label": "负责人", "type": "input", "value": "当前用户", "required": True},
            {"key": "updatedAt", "label": "日期", "type": "date", "value": datetime.date.today().isoformat()},
        ]
        for index, point in enumerate(points[:6]):
            fields.append({
                "key": f"point_{index + 1}",
                "label": point.get("title") or f"需求点 {index + 1}",
                "type": "textarea",
                "value": _text(point.get("detail") or "", 300),
                "span": 2,
                "rows": 2,
            })
        return {
            "kind": "form",
            "subtitle": summary or "填写并提交业务信息",
            "form": {
                "fields": fields,
                "submitLabel": "提交",
                "successTitle": "提交成功",
                "successText": "信息已保存，可在列表中查看。",
            },
        }
    if screen_type == "approval":
        rows = _point_rows(detail, screen.get("id") or "screen", _approval_status)
        statuses = ["待审批", "已通过", "已驳回"]
        return {
            "kind": "audit",
            "subtitle": summary or "审核并处理当前业务事项",
            "statusField": "status",
            "statusTabs": [{"value": "all", "label": "全部"}] + [{"value": status, "label": status} for status in statuses],
            "filters": [
                {"key": "keyword", "label": "关键字", "type": "input", "placeholder": "请输入申请单号/事项/申请人"},
                {"key": "status", "label": "状态", "type": "select", "options": statuses, "placeholder": "全部状态"},
                {"key": "owner", "label": "申请人", "type": "picker", "options": ["当前用户"]},
                {"key": "updatedAt", "label": "提交日期", "type": "date"},
            ],
            "columns": [
                {"key": "code", "label": "申请单号"},
                {"key": "name", "label": "申请事项"},
                {"key": "owner", "label": "申请人"},
                {"key": "priority", "label": "优先级"},
                {"key": "status", "label": "状态"},
                {"key": "updatedAt", "label": "提交时间"},
            ],
            "rows": rows,
            "actions": [
                {"key": "view", "label": "查看"},
                {"key": "audit", "label": "审核", "allowedStatuses": ["待审批"]},
            ],
            "batchActions": [
                {"key": "batch-approve", "label": "批量通过"},
                {"key": "batch-reject", "label": "批量驳回"},
            ],
            "toolbar": [{"key": "export", "label": "导出"}],
            "drawer": _drawer_config(detail, title),
        }
    rows = _point_rows(detail, screen.get("id") or "screen")
    statuses = []
    for row in rows:
        if row["status"] and row["status"] not in statuses:
            statuses.append(row["status"])
    point_actions = []
    for index, point in enumerate(points[:4]):
        label = (point.get("title") or "").strip()
        if label:
            point_actions.append({
                "key": f"point-{index + 1}",
                "label": label,
                "allowedStatuses": _LIST_EDITABLE_STATUSES,
            })
    toolbar = [{"key": "add", "label": "新增", "primary": True}, {"key": "export", "label": "导出"}]
    if screen_type == "export":
        toolbar = [{"key": "export", "label": "导出", "primary": True}, {"key": "refresh", "label": "刷新"}]
    return {
        "kind": "list",
        "subtitle": summary or "查询与管理业务数据",
        "statusField": "status",
        "statusTabs": [{"value": "all", "label": "全部"}] + [{"value": status, "label": status} for status in statuses[:6]],
        "filters": [
            {"key": "keyword", "label": "关键字", "type": "input", "placeholder": "请输入编号/事项/说明"},
            {"key": "status", "label": "状态", "type": "select", "options": statuses, "placeholder": "全部状态"},
            {"key": "priority", "label": "优先级", "type": "select", "options": ["P0", "P1", "P2", "P3"], "placeholder": "全部优先级"},
            {"key": "owner", "label": "负责人", "type": "picker", "options": ["当前用户"]},
            {"key": "updatedAt", "label": "更新日期", "type": "date"},
        ],
        "columns": [
            {"key": "code", "label": "编号"},
            {"key": "name", "label": "事项 / 名称"},
            {"key": "detail", "label": "说明"},
            {"key": "priority", "label": "优先级"},
            {"key": "status", "label": "状态"},
            {"key": "owner", "label": "负责人"},
            {"key": "updatedAt", "label": "更新时间"},
        ],
        "rows": rows,
        "actions": [
            {"key": "view", "label": "查看"},
            *point_actions,
            {"key": "edit", "label": "编辑", "allowedStatuses": _LIST_EDITABLE_STATUSES},
            {"key": "submit", "label": "提交", "allowedStatuses": _LIST_EDITABLE_STATUSES},
            {"key": "delete", "label": "删除", "danger": True, "allowedStatuses": _LIST_EDITABLE_STATUSES},
        ],
        "batchActions": [{"key": "batch-delete", "label": "批量删除", "danger": True}],
        "toolbar": toolbar,
        "drawer": _drawer_config(detail, title),
    }


def _build_screens(detail, allow_fallback=True, scope=None):
    context = " ".join([
        detail.get("title") or "", detail.get("summary") or "", detail.get("designLogic") or "",
        detail.get("designNote") or "", detail.get("designFlow") or "",
    ])
    domain = "audit" if re.search(r"审计|账期|报销|凭证|金额|财务", context) else "generic"
    screens = []
    used_types = set()

    def add(source, raw_title, hint):
        screen_type = _classify_screen(raw_title)
        if screen_type == "skip" or screen_type in used_types:
            return
        if screen_type == "generic" and source == "flow":
            return
        used_types.add(screen_type)
        screens.append({
            "id": f"screen-{len(screens) + 1}",
            "title": FIXED_TITLES.get(screen_type) or _clean_title(raw_title) or "页面",
            "type": screen_type, "hint": hint, "domain": domain,
            "requirementId": (scope or {}).get("requirementId"),
            "requirementTitle": (scope or {}).get("requirementTitle"),
        })

    for point in detail.get("points") or []:
        add("point", point.get("title") or "", point.get("detail") or "")
    for flow in _build_flows(detail):
        parsed = _split_flow_step(flow)
        add("flow", parsed["title"], parsed["detail"])
    if allow_fallback and not any(screen["type"] != "login" for screen in screens):
        screens.append({
            "id": f"screen-{len(screens) + 1}", "title": "工作台", "type": "dashboard",
            "hint": "", "domain": domain,
            "requirementId": (scope or {}).get("requirementId"),
            "requirementTitle": (scope or {}).get("requirementTitle"),
        })
    return [screen for screen in screens if screen["type"] == "login"] + [
        screen for screen in screens if screen["type"] != "login"
    ]


def generate_requirement_screens(detail, allow_fallback=False):
    screens = _build_screens(
        detail, allow_fallback, {"requirementId": detail.get("id"), "requirementTitle": detail.get("title")}
    )
    point_ids = [point.get("id") for point in detail.get("points") or []]
    result = []
    for screen in screens:
        enriched = {
            **screen,
            "group": _screen_group(screen),
            "requirementPointIds": point_ids,
        }
        if screen.get("type") not in ("login", "menu", "role", "permission", "profile", "scope"):
            enriched["page"] = build_page_config(screen, detail, detail.get("versionLabel") or "")
        result.append(enriched)
    return result


def _route_of(screen, index):
    routes = {
        "menu": "/system/menu", "permission": "/system/permission", "role": "/system/role",
        "profile": "/profile", "scope": "/system/scope", "approval": "/approval", "export": "/export",
        "form": "/form", "list": "/list", "dashboard": "/dashboard", "settings": "/settings",
    }
    return routes.get(screen.get("type")) or f"/page/{index + 1}"


def _component_of(screen):
    components = {
        "menu": "system/menu/index", "permission": "system/permission/index", "role": "system/role/index",
        "profile": "system/profile/index", "scope": "system/scope/index", "approval": "approval/index",
        "export": "export/index", "form": "form/index", "list": "list/index", "dashboard": "dashboard/index",
        "settings": "settings/index",
    }
    return components.get(screen.get("type")) or "page/index"


def _perm_of(screen):
    perms = {
        "menu": "system:menu:view", "permission": "system:permission:view", "role": "system:role:view",
        "profile": "system:profile:view", "scope": "system:scope:view", "approval": "approval:view",
        "export": "export:view",
    }
    return perms.get(screen.get("type")) or "page:view"


def _build_menus(app_screens):
    menus = []
    group_ids = {}
    order = 0
    for screen in app_screens:
        group = screen.get("group") or _screen_group(screen)
        if group in group_ids:
            continue
        order += 1
        group_id = f"menu-group-{order}"
        group_ids[group] = group_id
        menus.append({
            "id": group_id, "parentId": None, "name": group, "path": f"/group/{order}", "component": "Layout",
            "perm": "group", "sort": order, "visible": True, "enabled": True,
        })
    for index, screen in enumerate(app_screens):
        group = screen.get("group") or _screen_group(screen)
        menus.append({
            "id": f"menu-{screen['id']}", "parentId": group_ids.get(group), "name": screen["title"],
            "path": _route_of(screen, index), "component": _component_of(screen), "perm": _perm_of(screen),
            "sort": index + 2, "visible": True, "enabled": True,
        })
    return menus


def _build_roles():
    return [
        {"id": "role-super", "name": "超级管理员", "code": "SUPER_ADMIN", "users": ["admin"], "status": "启用", "builtin": True, "color": "#0b7285"},
        {"id": "role-ops", "name": "运营管理员", "code": "OPS_ADMIN", "users": ["zhangmin", "liulei", "wangqi"], "status": "启用", "builtin": False, "color": "#3b6ea5"},
        {"id": "role-viewer", "name": "只读访客", "code": "VIEWER", "users": ["guest01", "guest02"], "status": "启用", "builtin": False, "color": "#7a5aa6"},
    ]


def _build_approvals(detail, screens):
    text = " ".join(
        [detail.get("title") or "", detail.get("summary") or "", detail.get("designLogic") or ""]
        + [f"{screen.get('title') or ''} {screen.get('hint') or ''}" for screen in screens]
    )
    subject = "审批事项"
    if re.search(r"导出|下载", text):
        subject = "导出申请"
    elif re.search(r"报销|费用", text):
        subject = "报销单"
    elif re.search(r"采购", text):
        subject = "采购申请"
    return [
        {"id": "AP-2026-001", "title": f"{subject} #1024", "applicant": "张敏", "date": "2026-12-17 10:24", "amount": "12,800.00", "status": "待审批"},
        {"id": "AP-2026-002", "title": f"{subject} #1025", "applicant": "李磊", "date": "2026-12-17 09:40", "amount": "6,420.00", "status": "待审批"},
        {"id": "AP-2026-003", "title": f"{subject} #1023", "applicant": "王琪", "date": "2026-12-16 16:05", "amount": "28,000.00", "status": "已通过"},
    ]


def _escape_html(value):
    return (
        str(value or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        .replace('"', "&quot;").replace("'", "&#39;")
    )


def _last_login():
    now = datetime.datetime.now()
    return f"{now.year}/{now.month:02d}/{now.day:02d} {now.hour:02d}:{now.minute:02d}:{now.second:02d}"


def render_prototype_from_screens(screens, title, detail, design_context=None):
    app_screens = [screen for screen in screens if screen.get("type") != "login"]
    generated_at = iso_now()
    context = design_context or None
    data = {
        "generatedAt": generated_at,
        "meta": {
            "title": title,
            "projectName": (detail or {}).get("projectName") or "",
            "versionLabel": (detail or {}).get("versionLabel") or "",
        },
        "screens": [{
            "id": screen.get("id"), "title": screen.get("title"), "type": screen.get("type"),
            "domain": screen.get("domain"), "group": screen.get("group") or _screen_group(screen),
            "requirementId": screen.get("requirementId") or "",
            "requirementTitle": screen.get("requirementTitle") or "",
            "page": screen.get("page") or None,
        } for screen in screens],
        "menus": _build_menus(app_screens),
        "roles": _build_roles(),
        "permissionTree": PERMISSION_TREE,
        "permissionRows": PERMISSION_ROWS,
        "rolePermissions": DEFAULT_ROLE_PERMISSIONS,
        "approvals": _build_approvals(detail, screens),
        "designContext": {
            "framework": context.get("framework") or "",
            "uiLibrary": context.get("uiLibrary") or "",
            "profile": context.get("profile") or {},
            "references": context.get("references") or [],
            "sourceRepositories": context.get("sourceRepositories") or [],
        } if context else None,
        "profile": {
            "account": "admin", "name": "管理员", "nickname": "管理员", "phone": "138****8000",
            "email": "admin@example.com", "role": "超级管理员", "lastLogin": _last_login(),
        },
    }
    data_json = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    html = _TEMPLATE
    replacements = {
        "__PROTO_DESIGN_FRAMEWORK__": _escape_html((context or {}).get("framework") or ""),
        "__PROTO_DESIGN_UI_LIBRARY__": _escape_html((context or {}).get("uiLibrary") or ""),
        "__PROTO_TITLE__": _escape_html(title),
        "__PROTO_DATA__": data_json,
    }
    for token, value in replacements.items():
        html = html.replace(token, value)
    brand = (context or {}).get("brandColor")
    if brand and re.fullmatch(r"#[0-9a-fA-F]{3,8}", brand):
        html = html.replace("#0b7285", brand).replace("#409eff", brand)
    refined = refine_prototype_design(html, context)
    return {
        "html": refined["html"], "screens": [screen.get("title") for screen in screens],
        "generatedAt": generated_at, "design": refined["design"],
    }
