"""Determinism tests for the Python agent tool catalog."""
import copy
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import tool_catalog
import workbench_tools


class ToolCatalogTests(unittest.TestCase):
    def test_stable_order_name_and_hash(self):
        workbench = [{"name": "workbench_list", "description": "list", "parameters": {"type": "object", "properties": {}}}]
        mcp = [
            {"modelName": "mcp__b__z", "name": "z", "serverId": "b", "serverName": "B", "description": "", "inputSchema": {"type": "object"}, "readOnly": True},
            {"modelName": tool_catalog.mcp_model_tool_name("a", "x/y"), "name": "x/y", "serverId": "a", "serverName": "A", "description": "AX", "inputSchema": {"properties": {"k": {"type": "string"}}, "type": "object"}, "readOnly": False}
        ]
        first = tool_catalog.build_agent_tool_catalog(workbench, mcp)
        second = tool_catalog.build_agent_tool_catalog(workbench, list(reversed(mcp)))
        self.assertEqual(first["hash"], second["hash"])
        self.assertEqual(first["definitions"], second["definitions"])
        self.assertEqual(first["definitions"][1]["name"], "mcp__a__x_y")
        self.assertEqual(first["routes"]["mcp__a__x_y"]["toolName"], "x/y")
        self.assertEqual(len(first["hash"]), 64)
        self.assertEqual(first["formatVersion"], 1)

    def test_clone_and_non_finite_canonicalization(self):
        self.assertIsNone(tool_catalog.canonicalize_catalog_value(float("nan")))
        original = {"a": [{"b": 1}]}
        cloned = tool_catalog.clone_tool_catalog(copy.deepcopy(original))
        cloned["a"][0]["b"] = 2
        self.assertEqual(original["a"][0]["b"], 1)

    def test_exported_workbench_tools_form_catalog(self):
        self.assertGreater(len(workbench_tools.WORKBENCH_TOOLS), 30)
        self.assertIsNotNone(workbench_tools.get_workbench_tool("workbench_get_context"))
        catalog = workbench_tools.workbench_tool_catalog()
        self.assertEqual(len(catalog["definitions"]), len(workbench_tools.WORKBENCH_TOOLS))
        self.assertEqual(catalog["definitions"][0]["name"], "workbench_get_context")
        self.assertEqual(len(catalog["hash"]), 64)


if __name__ == "__main__":
    unittest.main()
