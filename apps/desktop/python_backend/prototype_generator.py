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
    if re.search(r"检索|查询|搜索|列表|清单", value):
        return "list"
    if re.search(r"提交|申请|录入|表单|新增|编辑|填写", value):
        return "form"
    return "generic"


def _clean_title(raw):
    return re.sub(r"[（(].*?[）)]", "", raw or "").strip()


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
    return [{**screen, "requirementPointIds": point_ids} for screen in screens]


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
    menus = [{
        "id": "menu-root", "parentId": None, "name": "系统管理", "path": "/system", "component": "Layout",
        "perm": "system", "sort": 1, "visible": True, "enabled": True,
    }]
    for index, screen in enumerate(app_screens):
        menus.append({
            "id": f"menu-{screen['id']}", "parentId": "menu-root", "name": screen["title"],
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
        "screens": [{
            "id": screen.get("id"), "title": screen.get("title"), "type": screen.get("type"),
            "domain": screen.get("domain"), "requirementId": screen.get("requirementId") or "",
            "requirementTitle": screen.get("requirementTitle") or "",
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
        html = html.replace("#0b7285", brand)
    refined = refine_prototype_design(html, context)
    return {
        "html": refined["html"], "screens": [screen.get("title") for screen in screens],
        "generatedAt": generated_at, "design": refined["design"],
    }
