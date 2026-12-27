"""Deterministic FlowRAG parity tests."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import flowrag


class FlowRagTests(unittest.TestCase):
    def test_selects_best_flow_and_builds_path(self):
        cards = [
            {"title": "审批流程", "summary": "审批导出", "steps": [{"label": "申请", "note": "提交"}, {"label": "审批", "note": "审核"}]},
            {"title": "其他流程", "summary": "无关", "steps": [{"label": "结束", "note": ""}]},
        ]
        result = flowrag.retrieve_flow_path(cards, "审批导出")
        self.assertEqual(result["path"], "申请 → 审批")
        self.assertEqual(result["card"]["title"], "审批流程")
        self.assertGreater(result["score"], 0)
        self.assertEqual(flowrag.flow_card_text(cards[0]), "审批流程：申请 → 审批")

    def test_empty_or_unmatched(self):
        self.assertIsNone(flowrag.retrieve_flow_path([], "x"))
        self.assertIsNone(flowrag.retrieve_flow_path([
            {"title": "A", "summary": "B", "steps": []}
        ], "完全无关"))


if __name__ == "__main__":
    unittest.main()
