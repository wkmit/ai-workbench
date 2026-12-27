"""Context compaction and tool-output pruning for the Python Agent runtime.

Port of compaction.ts; message fields use the same camelCase wire shape.
"""
import json
import math
import re
import time

import ai_client

COMPACTION_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

_CJK = re.compile(r'[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]')
_OVERFLOW = re.compile(r'(context[ _-]?(length|window)|maximum context|too many tokens|token limit|max[ _-]?tokens|上下文.{0,8}(上限|超限|过长)|超出.{0,8}(上下文|长度))', re.I)


def _js_len(value):
    return len(value.encode('utf-16-le')) // 2


def resolve_compaction_policy(config):
    context_window = max(4096, math.floor((config or {}).get('contextWindow') or 128000))
    max_output_tokens = max(0, min(8192, math.floor(context_window * 0.1)))
    headroom_tokens = 65536
    if context_window - max_output_tokens - headroom_tokens < context_window * 0.2:
        headroom_tokens = max(0, math.floor(context_window * 0.2))
    threshold_tokens = max(1024, math.floor(min(context_window * 0.8, context_window - max_output_tokens - headroom_tokens)))
    retain_tokens = max(256, math.floor((context_window - max_output_tokens) * 0.16))
    summary_max_tokens = max(512, min(4096, math.floor(threshold_tokens * 0.2)))
    return {
        'contextWindow': context_window, 'maxOutputTokens': max_output_tokens,
        'thresholdTokens': threshold_tokens, 'retainTokens': retain_tokens,
        'summaryMaxTokens': summary_max_tokens, 'headroomTokens': headroom_tokens
    }


def estimate_text_tokens(text):
    value = text or ''
    cjk = sum(1 for char in value if _CJK.match(char))
    return math.ceil(cjk + (_js_len(value) - cjk) * 0.25)


def _json_compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def estimate_message_tokens(message):
    tool_calls = _json_compact(message.get('toolCalls')) if message.get('toolCalls') else ''
    return 4 + estimate_text_tokens(message.get('content') or '') + estimate_text_tokens(tool_calls)


def estimate_messages_tokens(messages):
    return sum(estimate_message_tokens(message) for message in messages or [])


def prune_tool_messages(messages, max_chars=6000, spill=None):
    output = []
    for message in messages:
        content = message.get('content') or ''
        if message.get('role') != 'tool' or len(content) <= max_chars:
            output.append(message)
            continue
        if '…（工具输出过长，已截断 ' in content or content.startswith('【工具输出已落盘，仅展示头尾摘要】'):
            output.append(message)
            continue
        if not spill:
            updated = dict(message)
            updated['content'] = (
                content[:max_chars] + f"\n…（工具输出过长，已截断 {len(content) - max_chars} 字符）"
            )
            output.append(updated)
            continue
        record = spill(content)
        head_chars = 800
        tail_chars = 280
        omitted = max(0, len(content) - head_chars - tail_chars)
        updated = dict(message)
        updated['content'] = '\n'.join([
            f'【工具输出已落盘，仅展示头尾摘要】原始 {len(content)} 字符。',
            f"outputId={record.get('id')}",
            '需要完整内容或中间细节时，调用 workbench_read_tool_output（按 start / maxChars 分页读取）；不要编造未显示的内容。',
            '--- 头部 ---', content[:head_chars], f'…（中间省略 {omitted} 字符）…', '--- 尾部 ---',
            content[-tail_chars:]
        ])
        output.append(updated)
    return output


def is_context_overflow_error(error):
    message = str(error)
    return bool(_OVERFLOW.search(message))


def _select_tail_cut(messages, retain_tokens):
    if len(messages) <= 1:
        return 0
    cut = len(messages) - 1
    tail_tokens = estimate_message_tokens(messages[cut])
    for index in range(len(messages) - 2, -1, -1):
        tokens = estimate_message_tokens(messages[index])
        if tail_tokens + tokens > retain_tokens:
            break
        cut = index
        tail_tokens += tokens
    while cut > 0 and messages[cut].get('role') == 'tool':
        cut -= 1
        tail_tokens += estimate_message_tokens(messages[cut])
    return cut


def _fallback_summary(previous_summary, messages):
    lines = []
    if (previous_summary or '').strip():
        lines.append(previous_summary.strip())
    lines.append('（历史对话已自动压缩，以下为保留要点）')
    for message in messages:
        if message.get('role') == 'user' and (message.get('content') or '').strip():
            lines.append(f"- 用户：{(message.get('content') or '').strip()[:220]}")
    last_assistant = next(
        (message for message in reversed(messages) if message.get('role') == 'assistant' and (message.get('content') or '').strip()),
        None
    )
    if last_assistant:
        lines.append(f"- 最近结论：{(last_assistant.get('content') or '').strip()[:300]}")
    return '\n'.join(lines)[:8000]


def _format_transcript(messages):
    parts = []
    for message in messages:
        if message.get('role') == 'user':
            parts.append(f"[用户]\n{message.get('content', '')}")
        elif message.get('role') == 'assistant':
            calls = ''
            if message.get('toolCalls'):
                calls = '\n[工具调用]\n' + '\n'.join(
                    f"{call.get('name', '')} {_json_compact(call.get('arguments') or {})}" for call in message['toolCalls']
                )
            parts.append(f"[助手]\n{message.get('content', '')}{calls}")
        elif message.get('role') == 'tool':
            suffix = f" {message['toolCallId']}" if message.get('toolCallId') else ''
            parts.append(f"[工具结果{suffix}]\n{message.get('content', '')}")
    return '\n\n'.join(parts)


def _summarize_messages(previous_summary, messages, model_config, api_key, policy, summary_prefix=None):
    if not messages:
        return {'summary': previous_summary}
    if (model_config or {}).get('provider') == 'demo':
        return {'summary': _fallback_summary(previous_summary, messages)}
    started_at = time.time()
    try:
        if summary_prefix:
            instruction = '\n'.join(part for part in [
                f"Existing checkpoint:\n{previous_summary.strip()}\n" if previous_summary.strip() else '',
                'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
                'Include the current progress and key decisions, confirmed constraints, pending work and next steps, and important evidence from tools or documents.',
                'Do not invent facts. Preserve still-true facts from an earlier <compacted-summary> if present. Output only the checkpoint text and do not call any tool.'
            ] if part)
            result = ai_client.chat_completion(
                model_config, api_key,
                list(summary_prefix.get('messages') or []) + list(messages) + [{'role': 'user', 'content': instruction}],
                list(summary_prefix.get('tools') or []),
                {'timeoutMs': 60000, 'maxTokens': policy['summaryMaxTokens']}
            )
        else:
            transcript = _format_transcript(messages)
            summary_messages = [
                {'role': 'system', 'content': '\n'.join([
                    'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
                    'Include:', '- Current progress and key decisions made',
                    '- Confirmed constraints, requirements, decisions and baseline artifacts',
                    '- Open questions, pending tasks and next steps', '- Important evidence from tools or documents',
                    'Do not invent facts. Keep it concise, structured and actionable.', 'Reply with the summary text only.'
                ])},
                {'role': 'user', 'content': '\n'.join(part for part in [
                    f"Existing checkpoint:\n{previous_summary.strip()}\n" if previous_summary.strip() else '',
                    'Conversation to compact:',
                    transcript[:max(12000, policy['thresholdTokens'] * 2)], '', 'Write the updated handoff summary now.'
                ] if part)}
            ]
            result = ai_client.chat_completion(
                model_config, api_key, summary_messages, [],
                {'timeoutMs': 60000, 'maxTokens': policy['summaryMaxTokens']}
            )
        usage = dict(result.get('usage') or {})
        usage['estimatedCost'] = ai_client.estimate_usage_cost(usage, model_config)
        summary = (result.get('content') or '').strip()
        return {
            'summary': summary or _fallback_summary(previous_summary, messages), 'usage': usage,
            'durationMs': int((time.time() - started_at) * 1000)
        }
    except Exception as error:
        print(f"Context compaction summarization failed, using fallback: {error}")
        return {'summary': _fallback_summary(previous_summary, messages), 'durationMs': int((time.time() - started_at) * 1000)}


def compact_conversation(input_value):
    messages = input_value.get('messages') or []
    previous_summary = (input_value.get('previousSummary') or '').strip()
    policy = input_value.get('policy') or {}
    total_tokens = (estimate_text_tokens(previous_summary) + estimate_messages_tokens(messages)
                    + (input_value.get('overheadTokens') or 0))
    if not input_value.get('force') and total_tokens <= policy.get('thresholdTokens', 0):
        return {'changed': False, 'summary': previous_summary, 'keptMessages': messages, 'compactedMessages': []}
    cut = _select_tail_cut(messages, policy.get('retainTokens', 0))
    if cut == 0 and len(messages) > 1:
        cut = max(1, len(messages) - 1)
    while cut > 0 and messages[cut].get('role') == 'tool':
        cut -= 1
    if cut <= 0:
        return {'changed': False, 'summary': previous_summary, 'keptMessages': messages, 'compactedMessages': []}
    compacted_messages = messages[:cut]
    kept_messages = messages[cut:]
    if not compacted_messages:
        return {'changed': False, 'summary': previous_summary, 'keptMessages': messages, 'compactedMessages': []}
    on_status = input_value.get('onStatus')
    if on_status:
        on_status('上下文接近上限，正在压缩较早历史…')
    summarized = _summarize_messages(
        previous_summary, compacted_messages, input_value.get('modelConfig') or {},
        input_value.get('apiKey'), policy, input_value.get('summaryPrefix')
    )
    summary = (summarized.get('summary') or '').strip() or _fallback_summary(previous_summary, compacted_messages)
    result = {
        'changed': True, 'summary': summary, 'keptMessages': kept_messages, 'compactedMessages': compacted_messages
    }
    if summarized.get('usage'):
        result['usage'] = summarized['usage']
    if summarized.get('durationMs') is not None:
        result['durationMs'] = summarized['durationMs']
    return result
