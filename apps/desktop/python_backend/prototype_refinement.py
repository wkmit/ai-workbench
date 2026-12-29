"""Deterministic design-baseline refinement for generated prototypes.

Port of prototypeRefinement.ts: apply codebase design tokens and accessibility
CSS, self-check, repair and re-check without touching the prototype behaviour.
"""
import re

from project_intelligence import iso_now


def _css_safe(value):
    return re.sub(r"\s+", " ", re.sub(r"[<>{};\r\n]", " ", str(value or ""))).strip()


def _normalized_profile(context):
    raw = (context or {}).get("profile") or {}
    profile = {}
    primary = raw.get("primaryColor") or (context or {}).get("brandColor")
    if primary:
        profile["primaryColor"] = primary
    for key in (
        "accentColor", "backgroundColor", "surfaceColor", "textColor", "mutedColor",
        "borderColor", "sidebarColor", "fontFamily", "borderRadius", "layout",
    ):
        if raw.get(key):
            profile[key] = raw[key]
    if raw.get("colorTokens"):
        profile["colorTokens"] = raw["colorTokens"]
    return profile


def _has_design_token_expectation(profile):
    return any(profile.get(key) for key in (
        "primaryColor", "accentColor", "backgroundColor", "surfaceColor", "textColor",
        "mutedColor", "borderColor", "sidebarColor", "fontFamily", "borderRadius", "layout",
    ))


def _color_luminance(value):
    match = re.match(r"^#([0-9a-f]{3,8})$", str(value or ""), re.I)
    if not match:
        return None
    hex_value = match.group(1)
    expanded = "".join(char + char for char in hex_value) if len(hex_value) <= 4 else hex_value
    if len(expanded) < 6:
        return None
    channels = []
    for offset in (0, 2, 4):
        channel = int(expanded[offset:offset + 2], 16) / 255
        channels.append(channel / 12.92 if channel <= 0.03928 else ((channel + 0.055) / 1.055) ** 2.4)
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722


def _theme_css(profile, context):
    primary = _css_safe(profile.get("primaryColor") or "#0b7285")
    background = _css_safe(profile.get("backgroundColor") or "#eef3f7")
    surface = _css_safe(profile.get("surfaceColor") or "#ffffff")
    text = _css_safe(profile.get("textColor") or "#102a43")
    muted = _css_safe(profile.get("mutedColor") or "#8196a7")
    border = _css_safe(profile.get("borderColor") or "#dfe8ef")
    sidebar = _css_safe(profile.get("sidebarColor") or surface)
    font = _css_safe(profile.get("fontFamily") or '"Segoe UI Variable Text","Microsoft YaHei UI","Microsoft YaHei",sans-serif')
    radius = _css_safe(profile.get("borderRadius") or "10px")
    soft = f"color-mix(in srgb, {primary} 11%, white)"
    strong = f"color-mix(in srgb, {primary} 86%, black)"
    sidebar_luminance = _color_luminance(sidebar)
    dark_sidebar = sidebar_luminance is not None and sidebar_luminance < 0.32
    side_text = "#f5f9ff" if dark_sidebar else text
    side_muted = "rgba(233,242,250,.70)" if dark_sidebar else muted
    side_active_bg = "rgba(255,255,255,.14)" if dark_sidebar else soft
    side_active_text = "#ffffff" if dark_sidebar else primary
    framework = _css_safe((context or {}).get("framework") or "")
    ui_library = _css_safe((context or {}).get("uiLibrary") or "")
    framework_note = f" · 框架 {framework}" if framework else ""
    ui_note = f" · UI 库 {ui_library}" if ui_library else ""
    return "\n".join([
        '<style id="codebase-design-profile" data-source="frontend-codebase">',
        f"/* 由前端代码库抽取的设计基线自动生成{framework_note}{ui_note} */",
        ":root{",
        f"--brand:{primary};--brand-soft:{soft};--line:{border};--muted:{muted};--navy:{text};",
        f"--design-bg:{background};--design-surface:{surface};--design-text:{text};--design-radius:{radius};--design-font:{font};",
        "}",
        f"html,body{{background:{background};color:{text};font-family:{font};}}",
        f".shell{{background:{background};}}",
        f".side{{background:{sidebar};border-right-color:{border};}}",
        f".topbar{{background:{surface};border-bottom-color:{border};}}",
        f".panel,.stat,.shortcut,.modal,.table-wrap,.search,.user-btn,.btn,.field input,.field select,.field textarea,.filter-card,.table-card,.drawer,.d-head,.d-foot,.input,.select,.textarea,.record-row,.col-panel,.col-set-panel{{border-color:{border};}}",
        f".panel,.stat,.shortcut,.modal{{border-radius:{radius};}}",
        f".filter-card,.table-card,.drawer,.d-head,.d-foot{{background:{surface};}}",
        f".btn,.field input,.field select,.field textarea,.search,.user-btn{{border-radius:calc({_css_safe(profile.get('borderRadius') or '10px')} - 2px);}}",
        f".panel,.stat,.shortcut,.side,.topbar{{color:{text};}}",
        f".page-head h1,.modal-head h3,.detail-rows strong,.approval-detail h3{{color:{text};}}",
        f".page-head p,.muted,.side-title,.side-foot,.crumbs,.table th,.hint{{color:{muted};}}",
        f".table th{{background:{soft};}}",
        f".table td{{color:{text};}}",
        f".tab-item.on,.tag-item.on,.status-tab.on,.page-btn.on{{background:{soft};color:{primary};}}",
        f".side-group-title,.side-title,.side-foot,.record-time,.col-name{{color:{muted};}}",
        f".side .nav-item{{color:{side_muted};}}",
        f".side .nav-item:hover{{background:{side_active_bg};color:{side_text};}}",
        f".side .nav-item.active{{background:{side_active_bg};color:{side_active_text};}}",
        f".side .side-title,.side .side-foot,.side .brand small{{color:{side_muted};}}",
        f".side .brand strong{{color:{side_text};}}",
        f".btn.primary{{background:{primary};border-color:{primary};}}",
        f".btn.primary:hover{{background:{strong};border-color:{strong};}}",
        f".status.on{{background:{soft};color:{strong};}}",
        f".design-reference-strip{{border-color:{border};background:{soft};}}",
        f".design-reference{{border-color:{border};background:{surface};}}",
        "</style>",
    ])


def _a11y_css():
    return "\n".join([
        '<style id="codebase-design-a11y">',
        "button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--brand);outline-offset:2px}",
        "@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:.01ms !important;animation-iteration-count:1 !important;transition-duration:.01ms !important;scroll-behavior:auto !important}}",
        "</style>",
    ])


def _inject_before_head_end(html, snippet):
    if "</head>" not in html:
        return html
    return html.replace("</head>", snippet + "\n</head>", 1)


def _build_checks(profile, references_count):
    primary = (profile.get("primaryColor") or "").lower()

    def profile_applied(html):
        lowered = html.lower()
        return (
            'id="codebase-design-profile"' in html
            and (not primary or primary in lowered)
            and (not profile.get("fontFamily") or _css_safe(profile["fontFamily"]) in html)
            and (not profile.get("backgroundColor") or _css_safe(profile["backgroundColor"]) in html)
            and (not profile.get("borderRadius") or _css_safe(profile["borderRadius"]) in html)
        )

    return [
        {
            "label": "交互原型结构完整", "expected": True,
            "passed": lambda html: "interactive-prototype-v2" in html and "data-act" in html,
        },
        {
            "label": "业务页面组件（查询区 / 表格 / 抽屉 / 分页 / 确认框）", "expected": True,
            "passed": lambda html: all(marker in html for marker in (
                'data-proto="filter-card"', 'data-proto="table-card"', 'data-proto="drawer"',
                'data-proto="pagination"', 'data-proto="confirm"',
            )),
        },
        {
            "label": "状态驱动交互与校验（筛选 / 排序 / 列筛选 / 勾选 / 审核 / 角色）", "expected": True,
            "passed": lambda html: all(token in html for token in (
                "allowedStatuses", "biz-filter", "colFilters", "confirm-ok", "drawer-save", "roleKind",
            )),
        },
        {
            "label": "应用前端代码库设计令牌", "expected": _has_design_token_expectation(profile),
            "passed": profile_applied,
        },
        {
            "label": "挂接已有功能对照", "expected": references_count > 0,
            "passed": lambda html: references_count > 0,
        },
        {
            "label": "键盘焦点可见与减少动效", "expected": True,
            "passed": lambda html: 'id="codebase-design-a11y"' in html,
        },
    ]


def refine_prototype_design(html, context=None):
    profile = _normalized_profile(context)
    context = context or {}
    sources = context.get("sourceRepositories") or []
    references = context.get("references") or []
    checks = _build_checks(profile, len(references))
    current = html
    iterations = []
    pass_no = 1
    while pass_no <= 5:
        optimizations = []
        expected_before = [check for check in checks if check["expected"]]
        token_check = next((check for check in checks if check["label"] == "应用前端代码库设计令牌"), None)
        a11y_check = next((check for check in checks if check["label"] == "键盘焦点可见与减少动效"), None)
        if token_check and token_check["expected"] and not token_check["passed"](current) and 'id="codebase-design-profile"' not in current:
            current = _inject_before_head_end(current, _theme_css(profile, context))
            optimizations.append("应用前端代码库设计令牌：主色、背景、表面色、边框、字体与圆角")
        elif a11y_check and not a11y_check["passed"](current):
            current = _inject_before_head_end(current, _a11y_css())
            optimizations.append("补充键盘焦点可见样式与 prefers-reduced-motion 规则")
        passed = [check for check in expected_before if check["passed"](current)]
        score = round(len(passed) / len(expected_before) * 100) if expected_before else 100
        iterations.append({
            "pass": pass_no, "score": score, "checks": [check["label"] for check in passed],
            "optimizations": optimizations,
        })
        if not optimizations:
            break
        pass_no += 1
    last = iterations[-1] if iterations else {"score": 100}
    design = {
        "sourceRepositories": sources, "appliedProfile": profile, "references": references,
        "iterations": iterations, "finalScore": last.get("score", 100),
        "generatedAt": iso_now(),
    }
    return {"html": current, "design": design}
