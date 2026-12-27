"""Provider-agnostic tool-calling loop for the Python Agent runtime.

Includes the production concerns previously owned by the TypeScript graph:
append-only transcript checkpoints, tool-output pruning/spill, context
compaction (with warm-prefix summarization and overflow retry), per-request
usage records and pause/resume at a P0 tool-call boundary.
"""
import copy
import json
import math
import os
import time

import ai_client
import compaction

DEFAULT_MAX_TOOL_ITERATIONS = 32
DEFAULT_HARD_TRANSCRIPT_BYTES = 4 * 1024 * 1024


def _builtin_demo_available():
    """True only for the real stdlib client, not a test monkeypatch."""
    function = ai_client.stream_chat_completion
    return (
        getattr(function, "__module__", None) == ai_client.__name__
        and getattr(function, "__name__", None) == "stream_chat_completion"
    )


def _empty_usage():
    return {
        "promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "estimatedCost": 0,
        "cachedPromptTokens": 0, "cacheWriteTokens": 0, "cacheReported": True, "contextTokens": 0
    }


def _add_usage(total, usage, config):
    usage = usage or {}
    for key in ("promptTokens", "completionTokens", "totalTokens", "cachedPromptTokens", "cacheWriteTokens"):
        total[key] = (total.get(key) or 0) + (usage.get(key) or 0)
    total["cacheReported"] = bool(total.get("cacheReported")) and usage.get("cacheReported") is True
    total["contextTokens"] = usage.get("contextTokens") if usage.get("contextTokens") is not None else total.get("contextTokens") or 0
    total["estimatedCost"] = round(
        (total.get("estimatedCost") or 0) + ai_client.estimate_usage_cost(usage, config), 6
    )


def _tool_content(result):
    if result is None:
        return ""
    if isinstance(result, str):
        return result
    if isinstance(result, dict):
        if isinstance(result.get("content"), str):
            return result["content"]
        return json.dumps(result, ensure_ascii=False)
    return str(result)


def _hard_transcript_byte_limit():
    try:
        configured = float(os.environ.get("WORKBENCH_TRANSCRIPT_MAX_BYTES") or "")
    except Exception:
        configured = float("nan")
    return int(configured) if math.isfinite(configured) and configured >= 256 * 1024 else DEFAULT_HARD_TRANSCRIPT_BYTES


def _json_bytes(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _emergency_trim_transcript(messages, max_bytes):
    """Last-resort deterministic shrink, ported from agent.ts."""
    if _json_bytes(messages) <= max_bytes:
        return messages
    per_message_chars = 80_000
    trimmed = []
    for index, message in enumerate(messages):
        content = message.get("content") or ""
        if index == 0 or message.get("role") == "system" or len(content) <= per_message_chars:
            trimmed.append(message)
            continue
        head = int(per_message_chars * 0.75)
        tail = int(per_message_chars * 0.2)
        updated = dict(message)
        updated["content"] = (
            f"{content[:head]}\n…（单条消息过长，已截断 {len(content) - head - tail} 字符）…\n{content[-tail:]}"
        )
        trimmed.append(updated)
    if _json_bytes(trimmed) <= max_bytes:
        return trimmed
    system = trimmed[0]
    rest = trimmed[1:]
    notice = {
        "role": "user",
        "content": "【工作台运行时上下文｜体积限制】\n较早历史因 transcript 体积上限被裁剪；继续当前任务时以保留的最近内容为准。",
    }
    used = _json_bytes([system, notice])
    cut = len(rest)
    for index in range(len(rest) - 1, -1, -1):
        size = _json_bytes(rest[index])
        if used + size > max_bytes and cut < len(rest):
            break
        used += size
        cut = index
    while cut < len(rest) and rest[cut].get("role") == "tool":
        cut += 1
    return [system, notice, *rest[cut:]]


def _demo_response(state):
    state = state or {}
    input_text = str(state.get("input") or "").strip()
    mode = state.get("mode") or "execute"
    if mode == "plan":
        return "\n".join([
            "计划模式 · 只输出执行计划，不写入数据。", "",
            f"目标：围绕「{input_text or '当前需求'}」推进项目。",
            f"当前项目：{state.get('projectName', '')}（{state.get('projectStage', '')}）。",
            f"当前版本：{state.get('versionText')}。" if state.get("versionText") else "",
            f"当前需求：{state.get('requirementText')}" if state.get("requirementText") else "当前未选择具体需求。",
            "", "建议步骤：", "1. 明确目标、范围和验收口径。", "2. 检查当前需求点、设计流程和已有 PRD。",
            f"3. 按流程路径检查：{state.get('flowText')}。" if state.get("flowText") else "3. 检查需要补齐的流程和权限边界。",
            "4. 确认后切换到执行模式，常规产物会直接写入项目数据。", "",
            "需要确认：范围、验收标准、权限例外，以及是否保留现有版本产出。",
        ])
    if mode == "qa":
        if state.get("flowText"):
            return f"根据当前项目流程，{state.get('flowText')}。这类流程知识不能当成普通文档片段使用：需要保留顺序、审批节点和最终导出约束。"
        return (
            f"我已查看当前项目「{state.get('projectName', '')}」。当前阶段是「{state.get('projectStage', '')}」，"
            f"项目摘要为：{state.get('projectSummary', '')}。你可以继续问导出风险、审批边界或下一步安排。"
        )
    return (
        f"已在执行模式下接收：{input_text}。常规产物会直接写入项目数据；只有删除、切换上下文或修改项目/版本核心信息等 P0 级操作才进入沙箱等待确认。"
        f"当前项目「{state.get('projectName', '')}」、阶段「{state.get('projectStage', '')}」。"
    )


def _chunk_text(text):
    return [text[index:index + 24] for index in range(0, len(text), 24)]


def _request_record(config, options, kind, step_index, usage, compacted, duration_ms):
    record = {
        "provider": config.get("provider", ""), "model": config.get("model", ""),
        "kind": kind, "mode": options.get("mode") or None, "stepIndex": step_index,
        "promptTokens": usage.get("promptTokens", 0), "completionTokens": usage.get("completionTokens", 0),
        "totalTokens": usage.get("totalTokens", 0),
        "cachedPromptTokens": usage.get("cachedPromptTokens", 0) or 0,
        "cacheWriteTokens": usage.get("cacheWriteTokens", 0) or 0,
        "cacheReported": usage.get("cacheReported") is True,
        "estimatedCost": usage.get("estimatedCost", 0) or 0,
        "compacted": compacted, "durationMs": duration_ms,
    }
    catalog = options.get("toolCatalog")
    if catalog:
        record["catalogHash"] = catalog.get("hash", "")
        record["catalogFormatVersion"] = catalog.get("formatVersion", 0)
    return record


def _resume_state(options):
    resume = options.get("resume")
    if not resume:
        return None
    saved = copy.deepcopy(resume.get("state") or {})
    results = {}
    for entry in [*(saved.get("completedResults") or []), *(resume.get("resolvedResults") or [])]:
        call_id = entry.get("toolCallId")
        if call_id:
            results[call_id] = entry
    tool_order = saved.get("toolOrder") or []
    missing = [call_id for call_id in tool_order if call_id not in results]
    if missing:
        raise ValueError("暂停回合仍有未处理的待确认操作，无法继续")
    resumed_messages = copy.deepcopy(saved.get("messages") or [])
    for call_id in tool_order:
        resumed_messages.append({
            "role": "tool", "toolCallId": call_id, "content": results[call_id].get("content", "")
        })
    return saved, resumed_messages


def run_tool_loop(
    config, api_key, messages, tools, execute_tool,
    options=None
):
    """Run model → tool calls → model until a final answer or a P0 pause.

    ``options`` supports the original ``maxIterations``, ``onToken``,
    ``onStatus``, ``onTool`` and ``shouldStop`` hooks plus the production
    runtime hooks ``onTranscript``, ``onModelRequest``,
    ``onTranscriptArchive``, ``runtimeContextLayers``, ``spillToolOutput``,
    ``toolCatalog``, ``mode``, ``state`` and ``resume``.
    """
    options = dict(options or {})
    max_iterations = max(1, int(options.get("maxIterations") or (config or {}).get("maxToolIterations") or DEFAULT_MAX_TOOL_ITERATIONS))
    on_token = options.get("onToken")
    on_status = options.get("onStatus")
    on_tool = options.get("onTool")
    should_stop = options.get("shouldStop")
    pause_for = options.get("pauseFor")
    on_transcript = options.get("onTranscript")
    on_model_request = options.get("onModelRequest")
    on_transcript_archive = options.get("onTranscriptArchive")
    runtime_context_layers = options.get("runtimeContextLayers") or []
    tool_catalog = options.get("toolCatalog")
    started_at = time.time()
    usage = _empty_usage()
    tool_results = []
    iterations = 0
    executed_tool_calls = 0
    final_text = ""
    stopped_reason = "final"
    paused_info = None

    resume = _resume_state(options) if options.get("resume") else None
    if resume:
        saved, resumed_messages = resume
        messages[:] = resumed_messages
        saved_usage = saved.get("usage") or {}
        usage.update(saved_usage)
        for key, value in _empty_usage().items():
            usage.setdefault(key, value)
        iterations = int(saved.get("iterations") or 0)
        executed_tool_calls = int(saved.get("executedToolCalls") or 0)
        tool_catalog = saved.get("catalog") or tool_catalog
        runtime_context_layers = saved.get("runtimeContextLayers") or runtime_context_layers
        options["toolCatalog"] = tool_catalog
        options["runtimeContextLayers"] = runtime_context_layers
        if saved.get("mode"):
            options["mode"] = saved.get("mode")
        # The completed batch is now a safe append-only boundary.
        if on_transcript:
            on_transcript(copy.deepcopy(messages))

    policy = compaction.resolve_compaction_policy(config or {})
    append_only = True
    if tool_catalog is None and options.get("catalog"):
        tool_catalog = options.get("catalog")

    def emit_status(text):
        if on_status:
            on_status(text)

    def emit_transcript():
        if on_transcript:
            on_transcript(copy.deepcopy(messages))

    while True:
        if should_stop and should_stop():
            stopped_reason = "cancelled"
            break
        if iterations >= max_iterations:
            final_text = (
                f"本轮工具调用已达到单轮安全上限（{max_iterations} 轮）。已完成的操作和上下文均已保留，回复“继续”即可从当前状态接着执行。"
            )
            messages.append({"role": "assistant", "content": final_text})
            emit_transcript()
            stopped_reason = "max_iterations"
            break
        if (config or {}).get("provider") == "demo" and _builtin_demo_available():
            output = _demo_response(options.get("state") or {})
            for chunk in _chunk_text(output):
                if on_token:
                    on_token(chunk)
            messages.append({"role": "assistant", "content": output})
            iterations += 1
            final_text = output
            emit_transcript()
            stopped_reason = "final"
            break
        emit_status(f"第 {iterations + 1} 轮：正在调用模型…")

        # Work on a copy for this request. Compaction resets only this request's
        # working prefix; the committed transcript advances after the call.
        spill = options.get("spillToolOutput")
        working = compaction.prune_tool_messages(copy.deepcopy(messages), 6000, spill)
        compaction_applied = False
        summary_usage = _empty_usage()

        def compact_messages(force=False):
            nonlocal working, compaction_applied, summary_usage
            if len(working) <= 1:
                return False
            system_message = working[0]
            tools_json = json.dumps(tools or [], ensure_ascii=False, separators=(",", ":"))
            overhead_tokens = (
                compaction.estimate_text_tokens(system_message.get("content") or "")
                + compaction.estimate_text_tokens(tools_json) + 16
            )
            compacted = compaction.compact_conversation({
                "messages": working[1:], "overheadTokens": overhead_tokens, "policy": policy,
                "modelConfig": config or {}, "apiKey": api_key, "force": force, "onStatus": emit_status,
                "summaryPrefix": {"messages": [system_message], "tools": list(tools or [])},
            })
            if not compacted.get("changed"):
                return False
            compaction_applied = True
            if compacted.get("usage"):
                _add_usage(summary_usage, compacted["usage"], config or {})
                if on_model_request:
                    on_model_request(_request_record(
                        config or {}, options, "compaction", iterations + 1, compacted["usage"],
                        True, compacted.get("durationMs") or 0,
                    ))
            if on_transcript_archive:
                try:
                    on_transcript_archive({
                        "messages": copy.deepcopy(working), "model": (config or {}).get("model", ""),
                        "reason": "compaction-overflow" if force else "compaction-threshold",
                    })
                except Exception:
                    pass
            reset = [
                system_message,
                {
                    "role": "user",
                    "content": f"{compaction.COMPACTION_PREAMBLE}\n\n<compacted-summary>\n{compacted.get('summary', '')}\n</compacted-summary>",
                },
                *(compacted.get("keptMessages") or []),
            ]
            if runtime_context_layers:
                import agent_context
                reset = agent_context.append_context_updates(reset, runtime_context_layers)
            working = reset
            return True

        if len(working) > 1:
            compact_messages(False)
            if _json_bytes(working) > _hard_transcript_byte_limit():
                compacted_for_size = compact_messages(True)
                if not compacted_for_size or _json_bytes(working) > _hard_transcript_byte_limit():
                    working = _emergency_trim_transcript(working, _hard_transcript_byte_limit())

        request_started_at = time.time()
        result = None
        last_error = None
        network_retried = False
        overflow_retried = False
        emitted = False
        cancelled = False
        while result is None:
            if should_stop and should_stop():
                cancelled = True
                break
            try:
                def emit_token(token):
                    nonlocal emitted
                    emitted = True
                    if on_token:
                        on_token(token)

                result = ai_client.stream_chat_completion(
                    config, api_key, working, tools,
                    {"onToken": emit_token, "signal": options.get("signal"), "shouldStop": should_stop}
                )
            except ai_client.RequestCancelled:
                cancelled = True
                break
            except Exception as error:
                last_error = error
                if (should_stop and should_stop()) or emitted:
                    raise
                if not overflow_retried and compaction.is_context_overflow_error(error):
                    overflow_retried = True
                    if compact_messages(True):
                        emit_status("上下文超出模型窗口，已压缩较早历史，正在重试…")
                        continue
                if not network_retried:
                    network_retried = True
                    emit_status("模型请求失败，正在重试…")
                    continue
                raise
        if cancelled:
            stopped_reason = "cancelled"
            break
        if result is None:
            raise last_error or RuntimeError("模型调用失败")

        iterations += 1
        if isinstance(options.get("_runtime"), dict):
            options["_runtime"]["iteration"] = iterations
        raw_usage = result.get("usage") or {}
        call_usage = dict(raw_usage)
        call_usage["estimatedCost"] = ai_client.estimate_usage_cost(call_usage, config or {})
        _add_usage(usage, call_usage, config or {})
        if summary_usage.get("totalTokens"):
            _add_usage(usage, summary_usage, config or {})
        usage["contextTokens"] = raw_usage.get("promptTokens") or 0
        if on_model_request:
            on_model_request(_request_record(
                config or {}, options, "conversation", iterations, call_usage,
                compaction_applied, int((time.time() - request_started_at) * 1000),
            ))
        tool_calls = result.get("toolCalls") or []
        content = result.get("content") or ""
        assistant = {"role": "assistant", "content": content}
        if tool_calls:
            assistant["toolCalls"] = tool_calls
        working.append(assistant)
        messages[:] = working
        if not tool_calls:
            final_text = content
            emit_transcript()
            break
        batch_results = []
        pending_actions = []
        batch_paused = False
        cancelled_mid_batch = False
        for call in tool_calls:
            if should_stop and should_stop():
                stopped_reason = "cancelled"
                cancelled_mid_batch = True
                break
            name = call.get("name", "")
            arguments = call.get("arguments") or {}
            if isinstance(options.get("_runtime"), dict):
                options["_runtime"]["toolCallId"] = call.get("id", "")
            if on_tool:
                on_tool(name, "running")
            if on_status:
                on_status(f"执行工具：{name}")
            pause_action = pause_for(name, arguments, call.get("id", "")) if pause_for else None
            if pause_action:
                pending_actions.append(pause_action)
                batch_paused = True
                if on_tool:
                    on_tool(name, "sandbox")
                continue
            try:
                output = execute_tool(name, arguments)
                out_content = _tool_content(output)
            except Exception as error:
                out_content = f"工具执行失败：{error}"
                if on_tool:
                    on_tool(name, "error")
            else:
                if on_tool:
                    on_tool(name, "done")
            executed_tool_calls += 1
            batch_results.append({"toolCallId": call.get("id", ""), "name": name, "content": out_content})
        if cancelled_mid_batch:
            # Not persisted by the runtime: only the last committed transcript
            # boundary remains on disk after a mid-batch cancellation.
            for record in batch_results:
                messages.append({"role": "tool", "content": record["content"], "toolCallId": record["toolCallId"]})
            tool_results.extend(batch_results)
            break
        if batch_paused:
            tool_results.extend(batch_results)
            paused_info = {
                "pendingActions": pending_actions,
                "toolOrder": [call.get("id", "") for call in tool_calls],
                "completedResults": batch_results,
                "iterations": iterations,
                "executedToolCalls": executed_tool_calls,
                "usage": usage,
            }
            stopped_reason = "paused"
            break
        for record in batch_results:
            messages.append({"role": "tool", "content": record["content"], "toolCallId": record["toolCallId"]})
        tool_results.extend(batch_results)
        # Every provider tool call now has a matching tool result.
        emit_transcript()

    duration_ms = int((time.time() - started_at) * 1000)
    output = {
        "text": final_text, "usage": usage, "toolResults": tool_results, "messages": messages,
        "stoppedReason": stopped_reason,
        "metrics": {
            "steps": iterations + executed_tool_calls, "toolCalls": executed_tool_calls, "modelCalls": iterations,
            "durationMs": duration_ms
        }
    }
    if stopped_reason == "paused" and paused_info is not None:
        output["paused"] = paused_info
    return output
