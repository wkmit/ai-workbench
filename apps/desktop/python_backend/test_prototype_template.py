"""Tests for the business-oriented prototype generation rules and template."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import prototype_generator
import prototype_refinement

DETAIL = {
    "id": "r1",
    "requirementNo": "REQ-001",
    "title": "订单配车与取消配车",
    "summary": "销售订单提交后由销售公司完成配车、调整与取消配车，并保留操作记录。",
    "priority": "P0",
    "versionLabel": "v0.1",
    "designStatus": "已确认",
    "designLogic": "仅已提交订单可配车；配车后状态变为已配车；取消配车需说明原因；配车数量不得超过提报数量。",
    "designFlow": "订单审核 → 配车 → 发运确认",
    "designFlows": ["订单审核", "配车匹配 VIN", "发运确认"],
    "designImpacts": [
        {"dimension": "权限", "detail": "销售公司配车员可配车，经销商只读", "status": "待确认"},
        {"dimension": "异常", "detail": "VIN 不存在时提示且不落库", "status": "待确认"},
    ],
    "points": [
        {"id": "pt1", "title": "订单配车", "detail": "按 VIN 匹配可配车辆并批量设置", "status": "待确认"},
        {"id": "pt2", "title": "取消配车", "detail": "取消已配车辆并记录原因", "status": "已确认"},
        {"id": "pt3", "title": "订单调整", "detail": "调整订单配车数量与仓库", "status": "待确认"},
    ],
    "history": [
        {"id": "h1", "kind": "需求变更", "content": "补充取消配车原因必填规则", "createdAt": "2026-12-29T06:00:00.000Z"},
    ],
}


class PrototypeTemplateTests(unittest.TestCase):
    def _screens(self):
        return prototype_generator.generate_requirement_screens(DETAIL, True)

    def _html(self):
        detail = {**DETAIL, "title": "v0.1 版本原型", "projectName": "示例项目"}
        return prototype_generator.render_prototype_from_screens(
            self._screens(), "v0.1 版本原型", detail, None
        )["html"]

    def test_screens_derive_business_page_models(self):
        screens = self._screens()
        kinds = {screen["type"] for screen in screens}
        self.assertIn("list", kinds)
        self.assertIn("approval", kinds)
        list_screen = next(screen for screen in screens if screen["type"] == "list")
        page = list_screen["page"]
        self.assertEqual(page["kind"], "list")
        self.assertEqual([row["name"] for row in page["rows"]], ["订单配车", "取消配车", "订单调整"])
        self.assertTrue(page["filters"])
        self.assertEqual(page["drawer"]["tables"][0]["key"], "points")
        self.assertIn("audit", [action["key"] for action in next(
            screen for screen in screens if screen["type"] == "approval"
        )["page"]["actions"]])
        self.assertEqual(list_screen["group"], "业务办理")
        self.assertIn("订单审核", [screen["title"] for screen in screens])

    def test_rendered_template_contains_design_system_and_interactions(self):
        html = self._html()
        for marker in (
            'id="prototype-design-system"',
            'interactive-prototype-v2',
            'data-act="start"',
            'data-proto="tags-view"',
            'data-proto="filter-card"',
            'data-proto="table-card"',
            'data-proto="pagination"',
            'data-proto="drawer"',
            'data-proto="confirm"',
            'data-proto="picker"',
            "allowedStatuses",
            "biz-filter",
            "colFilters",
            "confirm-ok",
            "drawer-save",
            "roleKind",
        ):
            self.assertIn(marker, html, marker)
        self.assertIn("订单配车", html)
        self.assertIn("取消配车", html)
        self.assertIn("订单调整", html)
        self.assertIn("订单审核", html)

    def test_refinement_checks_cover_business_interactions(self):
        html = self._html()
        refined = prototype_refinement.refine_prototype_design(html, None)
        checks = prototype_refinement._build_checks({}, 0)
        for check in checks:
            if check["expected"]:
                self.assertTrue(check["passed"](refined["html"]), check["label"])
        self.assertEqual(refined["design"]["finalScore"], 100)


if __name__ == "__main__":
    unittest.main()
