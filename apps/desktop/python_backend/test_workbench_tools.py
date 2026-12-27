"""Read-only workbench tool executor tests using a fake Store."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import workbench_tools


class _FakeStore:
    def __init__(self):
        self.db = None

    def projects_list(self):
        return [{"id": "p1", "name": "项目", "stage": "实施", "progress": 42, "extra": "hidden"}]

    def versions_list(self, project_id):
        return [{"id": "v1", "label": "v1.0", "projectId": project_id, "isCurrent": True}]

    def requirements_list(self, project_id):
        return [{"id": "r1", "title": "需求", "projectId": project_id}]

    def documents_list(self, project_id):
        return [{"id": "d1", "title": "文档", "type": "项目", "status": "草稿",
                 "folderId": None, "enabled": True, "updatedAt": "今天", "content": "hidden"}]

    def get_prd(self, project_id, version_id):
        return {"id": "prd1", "projectId": project_id, "versionId": version_id, "sections": []}

    def get_existing_functionality_snapshot(self, project_id, options=None):
        return {"summary": "已有功能摘要", "repositories": [], "matches": []}

    def code_repositories_list(self, project_id):
        return [{"id": "repo1", "name": "前端", "module": "web", "businessUnitIds": ["u1"],
                 "index": {"framework": "React", "uiLibrary": "Ant Design"}}]


class _Db:
    def execute(self, *args):
        return self

    def fetchone(self):
        return None


class WorkbenchToolTests(unittest.TestCase):
    def setUp(self):
        self.store = _FakeStore()
        self.store.db = _Db()

    def test_list_projects_and_current_project_reads(self):
        projects = workbench_tools.execute_workbench_tool(self.store, "workbench_list_projects")
        self.assertEqual(projects, [{"id": "p1", "name": "项目", "stage": "实施", "progress": 42}])
        versions = workbench_tools.execute_workbench_tool(self.store, "workbench_list_versions")
        self.assertEqual(versions[0]["label"], "v1.0")
        requirements = workbench_tools.execute_workbench_tool(self.store, "workbench_list_requirements")
        self.assertEqual(requirements[0]["id"], "r1")
        docs = workbench_tools.execute_workbench_tool(self.store, "workbench_list_documents")
        self.assertNotIn("content", docs[0])
        self.assertEqual(docs[0]["title"], "文档")

    def test_unknown_tool_raises(self):
        with self.assertRaisesRegex(ValueError, "未知工作台工具"):
            workbench_tools.execute_workbench_tool(self.store, "nope")

    def test_get_requirement_returns_python_detail(self):
        self.store.get_requirement_detail = lambda requirement_id: {"id": requirement_id, "points": []}
        self.assertEqual(
            workbench_tools.execute_workbench_tool(self.store, "workbench_get_requirement", {"id": "r1"}),
            {"id": "r1", "points": []}
        )

    def test_get_prd_uses_requested_or_current_version(self):
        self.assertEqual(
            workbench_tools.execute_workbench_tool(self.store, "workbench_get_prd")["versionId"], "v1"
        )
        self.assertEqual(
            workbench_tools.execute_workbench_tool(self.store, "workbench_get_prd", {"versionId": "v2"})["versionId"], "v2"
        )

    def test_get_memory_reads_python_memory_helpers(self):
        self.store.get_memory_settings = lambda: {"persona": "P", "boundaries": "B", "rules": "R"}
        self.store.list_memory_items = lambda project_id, layer=None, version_id=None: [
            {"id": f"{layer}:{version_id or ''}", "layer": layer or "project"}
        ]
        result = workbench_tools.execute_workbench_tool(self.store, "workbench_get_memory", {})
        self.assertEqual(result["settings"]["persona"], "P")
        self.assertEqual(result["projectMemory"][0]["layer"], "project")
        self.assertEqual(result["versionMemory"][0]["id"], "version:v1")

    def test_get_context_uses_available_python_lists(self):
        self.store.business_units_list = lambda project_id: [{"id": "u1", "name": "U", "status": "active"}]
        self.store.requirements_list = lambda project_id: [{"id": "r1", "title": "R", "versionLabel": "v1.0", "priority": "P0"}]
        self.store.skills_list = lambda project_id: [{"id": "s1", "name": "S", "enabled": True}]
        self.store.workflows_list = lambda project_id: [{"id": "w1", "name": "W", "enabled": False}]
        self.store.mcp_servers_list = lambda project_id: [{"id": "m1", "name": "M", "enabled": True}]
        result = workbench_tools.execute_workbench_tool(self.store, "workbench_get_context")
        self.assertEqual(result["project"]["id"], "p1")
        self.assertEqual(result["businessUnits"], [{"id": "u1", "name": "U", "status": "active"}])
        self.assertEqual(result["requirements"][0]["version"], "v1.0")
        self.assertEqual(result["skills"][0]["name"], "S")
        self.assertEqual(result["mcpServers"][0]["id"], "m1")
        self.assertEqual(result["existingFunctionality"], "已有功能摘要")
        self.assertEqual(result["codeRepositories"], [{
            "id": "repo1", "name": "前端", "module": "web", "businessUnitIds": ["u1"],
            "indexed": True, "framework": "React", "uiLibrary": "Ant Design"
        }])

    def test_write_wrappers_delegate_to_store(self):
        calls = []
        self.store.update_document = lambda document_id, value: calls.append(("update", document_id, value)) or {"id": document_id}
        self.store.delete_document = lambda document_id: calls.append(("delete", document_id))
        self.store.create_document_folder = lambda project_id, value: calls.append(("folder", project_id, value)) or {"id": "f1"}
        self.store.delete_requirement = lambda requirement_id: calls.append(("delreq", requirement_id))
        result = workbench_tools.execute_workbench_tool(self.store, "workbench_update_document", {
            "id": "d1", "title": "T", "content": "", "enabled": False
        })
        self.assertEqual(result, {"id": "d1"})
        self.assertEqual(calls[0][2], {"title": "T", "content": "", "enabled": False})
        self.assertEqual(workbench_tools.execute_workbench_tool(self.store, "workbench_delete_document", {"id": "d1"}),
                         {"deleted": True, "id": "d1"})
        self.assertEqual(workbench_tools.execute_workbench_tool(self.store, "workbench_create_folder", {"name": "F"}),
                         {"id": "f1"})
        self.assertEqual(workbench_tools.execute_workbench_tool(self.store, "workbench_delete_requirement", {"id": "r1"}),
                         {"deleted": True, "id": "r1"})

    def test_project_version_and_requirement_tool_wrappers(self):
        calls = []
        self.store.update_project = lambda pid, value: calls.append(("p", pid, value)) or value
        self.store.set_current_project = lambda pid: calls.append(("cp", pid)) or {"id": pid}
        self.store.business_units_list = lambda pid: [{"id": "u1"}]
        self.store.create_version = lambda pid, value: calls.append(("cv", pid, value)) or value
        self.store.update_version = lambda vid, value: calls.append(("uv", vid, value)) or value
        self.store.set_current_version = lambda pid, vid: calls.append(("scv", pid, vid)) or []
        self.store.update_requirement = lambda rid, value: calls.append(("ur", rid, value))
        self.store.add_requirement_point = lambda rid, title, detail: {"pointId": "pt1"}
        self.store.update_requirement_point = lambda rid, value: {"requirementId": "r1"}
        self.store.delete_requirement_point = lambda rid: {"requirementId": "r1"}
        self.store.set_requirement_document = lambda rid, did, linked: calls.append(("link", rid, did, linked))
        self.store.get_requirement_detail = lambda rid: {"id": rid, "points": []}
        result = workbench_tools.execute_workbench_tool(self.store, "workbench_update_project", {"progress": 0, "name": "N"})
        self.assertEqual(result, {"progress": 0, "name": "N"})
        workbench_tools.execute_workbench_tool(self.store, "workbench_create_version", {"label": "v1", "summary": "s"})
        self.assertEqual(calls[1][2]["businessUnitId"], "u1")
        workbench_tools.execute_workbench_tool(self.store, "workbench_update_requirement", {"id": "r1", "title": "T"})
        self.assertEqual(calls[2][2], {"title": "T"})
        self.assertEqual(workbench_tools.execute_workbench_tool(
            self.store, "workbench_link_requirement_document", {"requirementId": "r1", "documentId": "d1"}),
            {"id": "r1", "points": []})


if __name__ == "__main__":
    unittest.main()
