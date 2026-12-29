"""Workbench tool schemas shared with the Python Agent runtime.

Schemas are exported from the TypeScript tool definitions so the prompt-facing
contract stays byte-for-byte compatible during migration. Executors are ported
to Python separately.
"""
import json
import pathlib
import re

_SCHEMA_PATH = pathlib.Path(__file__).with_name("workbench_tools_schema.json")
WORKBENCH_TOOLS = json.loads(_SCHEMA_PATH.read_text(encoding="utf-8"))
_BY_NAME = {tool["name"]: tool for tool in WORKBENCH_TOOLS}


def get_workbench_tool(name):
    return _BY_NAME.get(name)


def workbench_tool_definitions(tools=None):
    definitions = []
    for tool in (WORKBENCH_TOOLS if tools is None else tools):
        description = tool["description"]
        if tool.get("write"):
            description = description.replace(
                "执行模式需沙箱确认。",
                "P0 级操作，执行模式需沙箱确认。" if tool.get("confirmation") == "P0" else "执行模式直接写入。",
            )
        definitions.append({
            "name": tool["name"], "description": description, "parameters": tool["parameters"]
        })
    return definitions


def read_only_workbench_tools():
    return [tool for tool in WORKBENCH_TOOLS if not tool.get("write")]


def workbench_tool_catalog(mcp_tools=None):
    import tool_catalog
    return tool_catalog.build_agent_tool_catalog(workbench_tool_definitions(), mcp_tools or [])


def _current_project_id(store):
    row = store.db.execute("SELECT value FROM settings WHERE key = 'current_project_id'").fetchone()
    if row and row["value"]:
        found = store.db.execute("SELECT id FROM projects WHERE id = ?", (row["value"],)).fetchone()
        if found:
            return found["id"]
    projects = store.projects_list()
    if projects:
        return projects[0]["id"]
    raise ValueError("当前项目不存在")


def _parse_point_drafts(value):
    if not isinstance(value, list):
        return []
    result = []
    for item in value:
        if isinstance(item, str):
            title, detail = item.strip(), ""
        elif isinstance(item, dict):
            title = str(item.get("title") or item.get("name") or "").strip()
            detail = str(item.get("detail") or item.get("description") or "").strip()
        else:
            title, detail = "", ""
        if title:
            result.append({"title": title, "detail": detail})
    return result


def _extract_explicit_requirement_nos(text):
    pattern = re.compile(r"(?:REQ|SRS|BR|FR|NFR|需求(?:号|编号)?)\s*[:：#]?\s*[-_]?\s*\d+(?:\.\d+)*(?![个条项])", re.I)
    found = []
    for match in pattern.finditer(str(text or "")):
        raw = match.group(0).strip().upper()
        raw = re.sub(r"^(?:需求号|需求编号|编号)\s*[:：#]?\s*", "", raw)
        raw = re.sub(r"[\s\u3000]+", "-", raw).strip("#.:：、-")
        if raw and raw not in found:
            found.append(raw)
    return found


def _pick_version(store, args):
    versions = store.versions_list(_current_project_id(store))
    version_id = args.get("versionId")
    return (next((item for item in versions if item.get("id") == version_id), None)
            or next((item for item in versions if item.get("isCurrent")), None)
            or (versions[0] if versions else None))


def execute_workbench_tool(store, name, args=None, context=None):
    """Execute a workbench tool using Python Store methods.

    All 34 workbench tools are owned by the Python runtime. ``context`` carries
    the selected requirement for tools whose scope is context-sensitive.
    """
    args = args or {}
    context = context or {}
    tool = get_workbench_tool(name)
    if not tool:
        raise ValueError(f"未知工作台工具：{name}")
    if name == "workbench_list_projects":
        return [{
            "id": item["id"], "name": item["name"], "stage": item.get("stage"), "progress": item.get("progress")
        } for item in store.projects_list()]
    if name == "workbench_list_versions":
        return store.versions_list(_current_project_id(store))
    if name == "workbench_list_requirements":
        return store.requirements_list(_current_project_id(store))
    if name == "workbench_list_documents":
        return [{
            "id": item["id"], "title": item["title"], "type": item["type"], "status": item["status"],
            "folderId": item.get("folderId"), "enabled": item.get("enabled"), "updatedAt": item.get("updatedAt")
        } for item in store.documents_list(_current_project_id(store))]
    if name == "workbench_get_context":
        project_id = _current_project_id(store)
        projects = store.projects_list()
        project = next((item for item in projects if item.get("id") == project_id), projects[0] if projects else None)
        versions = store.versions_list(project_id)
        existing_functionality = store.get_existing_functionality_snapshot(project_id)
        return {
            "project": project,
            "currentVersion": next((item for item in versions if item.get("isCurrent")), None),
            "businessUnits": [
                {"id": item["id"], "name": item.get("name"), "status": item.get("status")}
                for item in store.business_units_list(project_id)
            ],
            "versions": [
                {"id": item["id"], "label": item.get("label"), "status": item.get("status"),
                 "isCurrent": item.get("isCurrent")}
                for item in versions
            ],
            "existingFunctionality": existing_functionality.get("summary") or "",
            "codeRepositories": [{
                "id": item["id"], "name": item.get("name"), "module": item.get("module"),
                "businessUnitIds": item.get("businessUnitIds") or [],
                "bindings": item.get("bindings") or [],
                "indexed": bool(item.get("index")),
                **({"framework": item["index"].get("framework")} if (item.get("index") or {}).get("framework") else {}),
                **({"uiLibrary": item["index"].get("uiLibrary")} if (item.get("index") or {}).get("uiLibrary") else {}),
            } for item in store.code_repositories_list(project_id)],
            "requirements": [
                {"id": item["id"], "title": item.get("title"), "version": item.get("versionLabel"),
                 "priority": item.get("priority")}
                for item in store.requirements_list(project_id)
            ],
            "documents": [
                {"id": item["id"], "title": item.get("title"), "type": item.get("type"),
                 "enabled": item.get("enabled")}
                for item in store.documents_list(project_id)
            ],
            "skills": [
                {"id": item["id"], "name": item.get("name"), "enabled": item.get("enabled")}
                for item in store.skills_list(project_id)
            ],
            "workflows": [
                {"id": item["id"], "name": item.get("name"), "enabled": item.get("enabled")}
                for item in store.workflows_list(project_id)
            ],
            "mcpServers": [
                {"id": item["id"], "name": item.get("name"), "enabled": item.get("enabled")}
                for item in store.mcp_servers_list(project_id)
            ],
        }
    if name == "workbench_get_existing_functionality":
        project_id = _current_project_id(store)
        return store.get_existing_functionality_snapshot(project_id, {
            "text": str(args.get("query") or ""),
            "businessUnitId": str(args.get("businessUnitId") or "") or None,
            "limit": max(4, min(40, int(args.get("limit") or 16) if isinstance(args.get("limit"), (int, float)) and not isinstance(args.get("limit"), bool) else 16)),
        })
    if name == "workbench_get_requirement":
        return store.get_requirement_detail(str(args.get("id") or ""))
    if name == "workbench_get_prd":
        project_id = _current_project_id(store)
        versions = store.versions_list(project_id)
        version_id = str(args.get("versionId") or "") or next(
            (item["id"] for item in versions if item.get("isCurrent")), ""
        )
        if not version_id:
            raise ValueError("当前项目没有版本")
        return store.get_prd(project_id, version_id)
    if name == "workbench_get_memory":
        project_id = _current_project_id(store)
        version_id = str(args.get("versionId") or "")
        if not version_id:
            current = _pick_version(store, {})
            version_id = current["id"] if current else ""
        if callable(getattr(store, "refresh_project_memory", None)):
            store.refresh_project_memory(project_id)
        if version_id and callable(getattr(store, "refresh_version_memory", None)):
            store.refresh_version_memory(project_id, version_id)
        return {
            "settings": store.get_memory_settings(),
            "projectMemory": store.list_memory_items(project_id, "project"),
            "versionMemory": store.list_memory_items(project_id, "version", version_id) if version_id else []
        }
    if name == "workbench_read_tool_output":
        output_id = str(args.get("outputId") or "").strip()
        try:
            start = float(args.get("start") or 0) if not isinstance(args.get("start"), (int, float)) else args["start"]
        except Exception:
            start = 0
        try:
            max_chars = float(args.get("maxChars") or 2000) if not isinstance(args.get("maxChars"), (int, float)) else args["maxChars"]
        except Exception:
            max_chars = 2000
        return store.read_tool_output(output_id, start, max_chars)
    if name == "workbench_create_project":
        return store.create_project({
            "name": str(args.get("name") or ""),
            "shortName": str(args["shortName"]) if args.get("shortName") else None,
            "summary": str(args["summary"]) if args.get("summary") else None,
            "stage": str(args["stage"]) if args.get("stage") else None,
        })
    if name == "workbench_update_document":
        updated = {}
        if args.get("title"):
            updated["title"] = str(args["title"])
        if args.get("type"):
            updated["type"] = str(args["type"])
        if args.get("status"):
            updated["status"] = str(args["status"])
        if "content" in args and args.get("content") is not None:
            updated["content"] = str(args.get("content"))
        if "folderId" in args and args.get("folderId") is not None:
            updated["folderId"] = str(args.get("folderId") or "") or None
        if isinstance(args.get("enabled"), bool):
            updated["enabled"] = args["enabled"]
        return store.update_document(str(args.get("id") or ""), updated)
    if name == "workbench_delete_document":
        document_id = str(args.get("id") or "")
        store.delete_document(document_id)
        return {"deleted": True, "id": document_id}
    if name == "workbench_create_folder":
        return store.create_document_folder(_current_project_id(store), {
            "name": str(args.get("name") or ""),
            "parentId": str(args["parentId"]) if args.get("parentId") else None
        })
    if name == "workbench_create_document":
        return store.create_document(_current_project_id(store), {
            "title": str(args.get("title") or ""),
            "type": str(args.get("type") or "文档"),
            "content": str(args.get("content") or ""),
            "status": str(args.get("status") or "草稿"),
            "folderId": str(args["folderId"]) if args.get("folderId") else None,
            "businessUnitId": str(args["businessUnitId"]) if args.get("businessUnitId") else None,
            "versionId": str(args["versionId"]) if args.get("versionId") else None,
            "autoClassify": True,
        })
    if name == "workbench_delete_requirement":
        requirement_id = str(args.get("id") or "")
        store.delete_requirement(requirement_id)
        return {"deleted": True, "id": requirement_id}
    if name == "workbench_update_project":
        value = {}
        for key in ("name", "shortName", "summary", "stage"):
            if args.get(key):
                value[key] = str(args[key])
        if isinstance(args.get("progress"), (int, float)) and not isinstance(args.get("progress"), bool):
            value["progress"] = args["progress"]
        return store.update_project(_current_project_id(store), value)
    if name == "workbench_set_current_project":
        return store.set_current_project(str(args.get("projectId") or ""))
    if name == "workbench_create_version":
        project_id = _current_project_id(store)
        unit_id = str(args.get("businessUnitId") or "")
        if not unit_id:
            units = store.business_units_list(project_id)
            unit_id = units[0]["id"] if units else ""
        if not unit_id:
            raise ValueError("请先创建业务单元")
        return store.create_version(project_id, {
            "label": str(args.get("label") or ""), "summary": str(args.get("summary") or ""),
            "businessUnitId": unit_id
        })
    if name == "workbench_update_version":
        value = {}
        for key in ("label", "summary", "status", "businessUnitId"):
            if args.get(key):
                value[key] = str(args[key])
        return store.update_version(str(args.get("versionId") or ""), value)
    if name == "workbench_set_current_version":
        return store.set_current_version(_current_project_id(store), str(args.get("versionId") or ""))
    if name == "workbench_update_requirement":
        value = {}
        for key in ("title", "summary", "versionId", "businessUnitId", "priority",
                    "refineStatus", "deliveryStatus", "designStatus"):
            if args.get(key):
                value[key] = str(args[key])
        requirement_id = str(args.get("id") or "")
        store.update_requirement(requirement_id, value)
        return store.get_requirement_detail(requirement_id)
    if name == "workbench_add_requirement_point":
        requirement_id = str(args.get("requirementId") or "")
        store.add_requirement_point(requirement_id, str(args.get("title") or ""), str(args.get("detail") or ""))
        return store.get_requirement_detail(requirement_id)
    if name == "workbench_update_requirement_point":
        value = {key: str(args[key]) for key in ("title", "detail", "status") if args.get(key)}
        changed = store.update_requirement_point(str(args.get("id") or ""), value)
        return store.get_requirement_detail(changed["requirementId"])
    if name == "workbench_delete_requirement_point":
        changed = store.delete_requirement_point(str(args.get("id") or ""))
        return store.get_requirement_detail(changed["requirementId"])
    if name == "workbench_link_requirement_document":
        requirement_id = str(args.get("requirementId") or "")
        document_id = str(args.get("documentId") or "")
        linked = args.get("linked") is not False
        store.set_requirement_document(requirement_id, document_id, linked)
        return store.get_requirement_detail(requirement_id)
    if name == "workbench_create_requirement":
        project_id = _current_project_id(store)
        version = _pick_version(store, args)
        if not version:
            raise ValueError("请先创建版本")
        explicit = _extract_explicit_requirement_nos(f"{args.get('title') or ''}\n{args.get('summary') or ''}")
        if len(explicit) > 1:
            raise ValueError(
                f"检测到多个需求号（{'、'.join(explicit)}）：请改用 workbench_create_requirements_batch，按需求号逐项拆分创建，不能合并为一个需求"
            )
        created = store.create_requirement(project_id, {
            "requirementNo": str(args["requirementNo"]) if args.get("requirementNo") else None,
            "title": str(args.get("title") or ""), "summary": str(args.get("summary") or ""),
            "versionId": version["id"],
            "businessUnitId": str(args.get("businessUnitId") or "") or version.get("businessUnitId") or "",
            "priority": str(args.get("priority") or "P1")
        })
        requirement_id = created["requirementId"]
        for point in _parse_point_drafts(args.get("points")):
            store.add_requirement_point(requirement_id, point["title"], point["detail"])
        return store.get_requirement_detail(requirement_id)
    if name == "workbench_create_requirements_batch":
        project_id = _current_project_id(store)
        version = _pick_version(store, args)
        if not version:
            raise ValueError("请先创建版本")
        raw = args.get("requirements")
        if not isinstance(raw, list) or not raw:
            raise ValueError("请提供 requirements 数组")
        if any(not isinstance(item, dict) for item in raw):
            raise ValueError("requirements 中存在无效项")
        details = []
        for index, draft in enumerate(raw):
            title = str(draft.get("title") or "").strip()
            description = str(draft.get("description") or draft.get("summary") or "").strip()
            if not title:
                raise ValueError(f"第 {index + 1} 个需求缺少标题")
            if not description:
                raise ValueError(f"需求「{title}」缺少 description 需求描述")
            points = _parse_point_drafts(draft.get("points"))
            if not points:
                raise ValueError(f"需求「{title}」缺少需求点：请先理解描述并拆出至少一个可独立验证的 points")
            requirement_no = draft.get("requirementNo") or draft.get("requirement_no") or draft.get("no")
            created = store.create_requirement(project_id, {
                "requirementNo": str(requirement_no) if requirement_no else None,
                "title": title, "summary": description, "versionId": version["id"],
                "businessUnitId": str(args.get("businessUnitId") or "") or version.get("businessUnitId") or "",
                "priority": str(draft.get("priority") or args.get("priority") or "P1")
            })
            requirement_id = created["requirementId"]
            for point in points:
                store.add_requirement_point(requirement_id, point["title"], point["detail"])
            details.append(store.get_requirement_detail(requirement_id))
        return {
            "count": len(details), "createdVersion": version.get("label"),
            "requirements": [{
                "id": detail["id"], "requirementNo": detail.get("requirementNo") or "",
                "requirementNoSource": "provided" if detail.get("requirementNo") else "auto-id",
                "title": detail["title"], "description": detail["summary"], "priority": detail["priority"],
                "status": detail["refineStatus"],
                "points": [{"id": point["id"], "title": point["title"], "detail": point["detail"], "status": point["status"]}
                           for point in detail["points"]]
            } for detail in details]
        }
    if name == "workbench_generate_brp":
        return store.generate_brp(_current_project_id(store), str(args.get("versionId") or "") or None)
    if name == "workbench_save_brp":
        return store.save_brp(_current_project_id(store), str(args.get("versionId") or "") or None, {
            "title": str(args["title"]) if args.get("title") else None,
            "content": str(args.get("content") or ""),
        })
    if name == "workbench_generate_prototype":
        selected = str(context.get("requirementId") or "")
        requested = str(args.get("requirementId") or "")
        if selected and requested and selected != requested:
            raise ValueError("当前上下文已选择其他需求，只能新增当前需求的原型页面")
        requirement_id = selected or requested
        if not requirement_id:
            raise ValueError("请先选择需求")
        return store.generate_requirement_prototype(requirement_id, {"incremental": True})
    if name == "workbench_check_version_risks":
        project_id = _current_project_id(store)
        version_id = str(args.get("versionId") or "")
        if not version_id:
            version_id = next(
                (item["id"] for item in store.versions_list(project_id) if item.get("isCurrent")), ""
            )
        if not version_id:
            raise ValueError("当前项目没有版本")
        return store.generate_version_risks(project_id, version_id)
    if name == "workbench_generate_prd":
        project_id = _current_project_id(store)
        version_id = str(args.get("versionId") or "")
        if not version_id:
            version_id = next(
                (item["id"] for item in store.versions_list(project_id) if item.get("isCurrent")), ""
            )
        if not version_id:
            raise ValueError("当前项目没有版本")
        return store.generate_prd(project_id, version_id)
    if name == "workbench_save_prd":
        raw_sections = args.get("sections")
        sections = [{
            "id": section.get("id") or f"s-{index + 1}",
            "title": section.get("title") or f"章节 {index + 1}",
            "body": section.get("body") or "",
        } for index, section in enumerate(raw_sections)] if isinstance(raw_sections, list) else []
        return store.save_prd(_current_project_id(store), str(args.get("versionId") or ""), {
            "title": str(args["title"]) if args.get("title") else None,
            "version": str(args["version"]) if args.get("version") else None,
            "sections": sections,
        })
    raise ValueError(f"未实现的工作台工具：{name}")
