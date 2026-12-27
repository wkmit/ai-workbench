"""Read-only requirement annotation layer for version prototypes."""
import json
import pathlib
import re

_LAYER_TEMPLATE = (pathlib.Path(__file__).with_name("prototype_annotation_layer.html")).read_text(encoding="utf-8")


def _clean(value):
    value = re.sub(r"\[来源:[^\]]+\]", "", value or "")
    value = re.sub(r"[`*_#>]", "", value)
    return re.sub(r"\s+", " ", value).strip()


def _matching_lines(markdown, needles, limit=8):
    useful = [item.strip() for item in needles if item.strip() and len(item.strip()) >= 2]
    if not useful:
        return []
    result = []
    for raw in re.split(r"\r?\n", markdown or ""):
        line = _clean(re.sub(r"^\s*[-*\d.]+\s*", "", raw))
        if not line or len(line) < 4:
            continue
        if any(needle in line for needle in useful):
            if line not in result and len(result) < limit:
                result.append(line)
    return result


def build_version_prototype_annotations(screens, requirements, prd):
    notes = {}
    prd_markdown = "\n\n".join(
        f"## {section.get('title', '')}\n\n{section.get('body', '')}"
        for section in ((prd or {}).get("sections") or [])
    ) if prd else ""
    for screen in screens:
        if screen.get("type") == "login":
            continue
        requirement = next((item for item in requirements if item.get("id") == screen.get("requirementId")), None)
        if requirement is None:
            requirement = next((item for item in requirements if item.get("title") == screen.get("requirementTitle")), None)
        if requirement is None and len(requirements) == 1:
            requirement = requirements[0]
        points = (requirement or {}).get("points") or []
        point_titles = [point.get("title") or "" for point in points]
        needles = [((requirement or {}).get("title") or screen.get("requirementTitle") or ""), *point_titles]
        needles = [item for item in needles if item]
        todo_lines = [
            _clean(line) for line in (prd_markdown.split("\n") if prd_markdown else [])
        ]
        todo_lines = [
            line for line in todo_lines
            if re.search(r"TODO|待确认|待定", line)
            and (not needles or any(needle in line for needle in needles))
        ][:4]
        impacts = (requirement or {}).get("designImpacts") or []
        flows = (requirement or {}).get("designFlows") or []
        flow = (requirement or {}).get("designFlow") or ""
        notes[screen["id"]] = {
            "screenId": screen["id"], "title": screen.get("title") or "",
            "requirementId": (requirement or {}).get("id") or screen.get("requirementId") or "",
            "requirementTitle": (requirement or {}).get("title") or screen.get("requirementTitle") or "版本通用页面",
            "purpose": (requirement or {}).get("summary") or "该页面属于版本原型的通用交互初稿，用于支持业务讨论与流程验证。",
            "points": [f"{point.get('title', '')}{'：' + point.get('detail') if point.get('detail') else ''}" for point in points],
            "process": flows if flows else ([flow] if flow else []),
            "rules": [(requirement or {}).get("designLogic")] if (requirement or {}).get("designLogic") else [],
            "permissions": [
                f"{impact.get('detail', '')}（{impact.get('status', '')}）"
                for impact in impacts if re.search(r"权限|角色|数据范围", impact.get("dimension") or "")
            ],
            "exceptions": [
                impact.get("detail") or "" for impact in impacts
                if re.search(r"异常|失败|恢复", f"{impact.get('dimension') or ''} {impact.get('detail') or ''}")
            ],
            "acceptance": [
                f"能够验证「{point.get('title', '')}」的业务结果，并覆盖主要异常路径。" for point in points
            ] if points else [],
            "pending": todo_lines,
            "prdExcerpts": _matching_lines(prd_markdown, needles, 8) if prd_markdown else [],
        }
    return notes


def inject_prototype_annotations(html, notes):
    if 'id="prototype-annotation-panel"' in html:
        return html
    encoded = json.dumps(notes, ensure_ascii=False, separators=(",", ":"))
    encoded = encoded.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    layer = _LAYER_TEMPLATE.replace("__PROTO_NOTES_JSON__", encoded)
    return html.replace("</body>", layer + "\n</body>", 1)
