"""Deterministic per-turn agent tool catalog (Python port of toolCatalog.ts)."""
import copy
import hashlib
import json
import math
import re

TOOL_CATALOG_FORMAT_VERSION = 1


def canonicalize_catalog_value(value):
    if isinstance(value, list):
        return [canonicalize_catalog_value(item) for item in value]
    if isinstance(value, dict):
        return {key: canonicalize_catalog_value(value[key]) for key in sorted(value)}
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def _json_compatible(value):
    if isinstance(value, dict):
        return {key: _json_compatible(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_json_compatible(item) for item in value]
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return int(value)
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def stable_catalog_stringify(value):
    return json.dumps(
        _json_compatible(canonicalize_catalog_value(value)),
        ensure_ascii=False, separators=(",", ":"), allow_nan=False
    )


def mcp_model_tool_name(server_id, tool_name):
    return "mcp__" + re.sub(r"[^a-zA-Z0-9_-]", "_", str(server_id or "")) + "__" + re.sub(
        r"[^a-zA-Z0-9_-]", "_", str(tool_name or "")
    )


def build_agent_tool_catalog(workbench_definitions, mcp_tools):
    sorted_mcp = sorted(mcp_tools or [], key=lambda tool: tool.get("modelName", ""))
    definitions = list(workbench_definitions or []) + [{
        "name": tool.get("modelName", ""),
        "description": tool.get("description") or "",
        "parameters": canonicalize_catalog_value(tool.get("inputSchema") or {"type": "object", "properties": {}})
    } for tool in sorted_mcp]
    canonical_definitions = canonicalize_catalog_value(definitions)
    routes = {}
    for tool in sorted_mcp:
        routes[tool.get("modelName", "")] = {
            "serverId": tool.get("serverId"), "serverName": tool.get("serverName"),
            "toolName": tool.get("name"), "readOnly": tool.get("readOnly")
        }
    digest = hashlib.sha256(stable_catalog_stringify(canonical_definitions).encode("utf-8")).hexdigest()
    return {
        "formatVersion": TOOL_CATALOG_FORMAT_VERSION,
        "hash": digest,
        "definitions": canonical_definitions,
        "routes": routes
    }


def clone_tool_catalog(catalog):
    return copy.deepcopy(catalog)
