"""Deterministic FlowRAG path retrieval (Python port of flowrag.ts)."""
import re

_SPLIT = re.compile(r"[\s,，。；;：:、/\\]+")


def retrieve_flow_path(cards, query):
    if not cards:
        return None
    normalized = str(query or "").strip().lower()
    tokens = [token.strip() for token in _SPLIT.split(normalized) if len(token.strip()) >= 2]
    best = None
    for card in cards:
        steps = card.get("steps") or []
        haystack = " ".join([
            str(card.get("title") or ""), str(card.get("summary") or ""),
            *[f"{step.get('label', '')} {step.get('note', '')}" for step in steps]
        ]).lower()
        score = sum(len(token) for token in tokens if token in haystack)
        for keyword in ("审批", "导出", "流程", "申请", "水印", "检索"):
            if keyword in normalized and keyword in haystack:
                score += 3
        if score > 0 and (best is None or score > best["score"]):
            best = {"card": card, "score": score, "path": " → ".join(str(step.get("label", "")) for step in steps)}
    return best


def flow_card_text(card):
    path = " → ".join(str(step.get("label", "")) for step in card.get("steps") or [])
    return f"{card.get('title', '')}：{path}"
