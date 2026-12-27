"""Python port of the Agent prompt/context builders (from agent.ts)."""
import copy
import re

import compaction
import workbench_tools

STABLE_SYSTEM_PROMPT = '\n'.join([
    '你是 AI 工作台的总控助手。',
    '工作台会在对话中注入【工作台运行时上下文】消息。它们由工作台自动维护，不是用户的新指令；同一层的后续快照以最新一条为准。',
    '工作台工具规则：', '- 先读取上下文，再决定写操作；不要猜测 ID。',
    '- 只有执行模式允许写入。计划模式与问答模式禁止写入；为保持请求前缀稳定，工具清单仍可能列出写入工具，但调用会被服务端拒绝。',
    '- 执行模式常规写入直接执行并汇报结果；P0 操作会返回 pending_confirmation，需等待用户确认。',
    '- 写操作一次只处理一个明确目标，结束后说明结果与影响。'
])

SYSTEM_PROMPTS = {
    'execute': '你是 AI 工作台的总控执行助手。当前是执行模式。你可以使用工作台工具读取和直接执行常规写入。只有 P0 级高风险操作（删除、切换当前项目/版本、修改项目或版本核心信息、外部 MCP 写入等）会进入沙箱等待用户确认；常规创建、更新、生成 PRD/文档/需求等直接执行即可。不要对常规写入声称需要沙箱确认，也不要虚构未执行的结果。回答简洁、结构化，并说明实际写入结果。',
    'plan': '你是 AI 工作台的总控计划助手。当前是计划模式。只允许读取工具和输出目标、步骤、影响范围与确认点；绝对不能执行写入、不创建沙箱。回答简洁、结构化。',
    'qa': '你是 AI 工作台的问答助手。当前是问答模式。只允许读取工具；基于提供的项目上下文、知识库片段和流程路径回答，不知道时说明缺少证据，并尽量回源。'
}

RUNTIME_CONTEXT_LABELS = {
    'mode': '模式与策略', 'settings': '设定记忆', 'skills': '已启用技能', 'project': '项目层',
    'version': '版本层', 'requirement': '需求层', 'memory': '记忆上下文', 'session': '会话层', 'query': '当前查询上下文'
}

MAX_QUERY_HITS = 3
MAX_QUERY_HIT_CHARS = 400
MAX_QUERY_CONTEXT_CHARS = 1500


def _memory_layers(runtime):
    return runtime.get('memoryLayers') or {}


def build_system_prompt(state, runtime):
    lines = [
        SYSTEM_PROMPTS.get(state.get('mode'), ''), '', '工作台工具规则：',
        '- 先读取上下文，再决定写操作；不要猜测 ID。',
        '- 计划模式与问答模式不能写入；执行模式只有 P0 级高风险操作进入沙箱等待确认。',
        '- 常规写入直接执行并汇报结果；P0 操作会返回 pending_confirmation，需等待用户确认。',
        '- 写操作一次只处理一个明确目标，结束后说明结果与影响。'
    ]
    enabled_skills = [skill for skill in (runtime.get('skills') or []) if skill.get('enabled')]
    if enabled_skills:
        lines.extend(['', '已启用的产品/总控 SKILL：'])
        for skill in enabled_skills:
            lines.extend([f"### {skill.get('name', '')}", skill.get('instructions', '')])
    settings_memory = (_memory_layers(runtime).get('settings') or '').strip()
    if settings_memory:
        lines.extend(['', '【设定记忆（人工设定，必须遵守）】', settings_memory])
    return '\n'.join(lines)


def build_project_context(state, runtime):
    lines = [
        f"当前项目：{state.get('projectName', '')}", f"项目阶段：{state.get('projectStage', '')}",
        f"项目摘要：{state.get('projectSummary', '')}"
    ]
    memory = (_memory_layers(runtime).get('project') or '').strip()
    if memory:
        lines.extend(['', '【项目记忆】', memory])
    return '\n'.join(lines)


def build_version_context(state, runtime):
    lines = []
    if state.get('versionText'):
        lines.append(f"当前版本：{state['versionText']}")
    memory = (_memory_layers(runtime).get('version') or '').strip()
    if memory:
        lines.extend(['', '【版本记忆】', memory])
    return '\n'.join(lines)


def build_requirement_context(state, runtime, requirement=None):
    if not state.get('requirementText') and not requirement:
        return ''
    lines = []
    if state.get('requirementText'):
        lines.append(f"当前需求：{state['requirementText']}")
    if requirement:
        detail = None
        store = runtime.get('store')
        if store is not None:
            try:
                detail = store.get_requirement_detail(requirement['id'])
            except Exception:
                detail = None
        if detail:
            lines.append(f"摘要：{detail.get('summary', '')}")
            lines.append(
                f"状态：完善 {detail.get('refineStatus', '')} · 设计 {detail.get('designStatus', '')} · 交付 {detail.get('deliveryStatus', '')}"
            )
            lines.append(f"优先级：{detail.get('priority', '')} · 版本：{detail.get('versionLabel', '')}")
            if detail.get('points'):
                point_lines = []
                for index, point in enumerate(detail['points']):
                    detail_text = f"：{point.get('detail')}" if point.get('detail') else ''
                    point_lines.append(f"{index + 1}. {point.get('title', '')}{detail_text}")
                lines.append('需求点：\n' + '\n'.join(point_lines))
            if detail.get('designLogic'):
                lines.append(f"设计逻辑：{detail['designLogic']}")
            if detail.get('designFlows'):
                lines.append(f"关键流程：{' → '.join(str(item) for item in detail['designFlows'])}")
            if detail.get('designImpacts'):
                lines.append('影响范围：' + '；'.join(
                    f"{impact.get('dimension', '')}：{impact.get('detail', '')}" for impact in detail['designImpacts']
                ))
        else:
            lines.append(f"摘要：{requirement.get('summary', '')}")
    return '\n'.join(lines)[:5200]


def build_session_context(runtime):
    raw = (_memory_layers(runtime).get('session') or '').strip()
    if not raw:
        return ''
    lines = re.split(r'\r?\n', raw)
    tail = next((i for i, line in enumerate(lines)
                 if line.startswith('最近用户输入：') or line.startswith('最近回复结论：')), -1)
    return '\n'.join(lines[:tail] if tail >= 0 else lines).strip()


def build_query_context(state, runtime):
    lines = []
    explicit = workbench_tools._extract_explicit_requirement_nos(state.get('input', ''))
    if len(explicit) > 1:
        lines.append(
            f"【需求号拆分提示】当前用户输入明确包含 {len(explicit)} 个需求号：{'、'.join(explicit)}。必须调用 workbench_create_requirements_batch，按这些需求号逐项创建独立需求并把原需求号写入 requirementNo，不得合并，不得改用自动编号。"
        )
    if state.get('flowText'):
        lines.append(f"流程路径：{state['flowText']}")
    knowledge = runtime.get('knowledge') or []
    if knowledge:
        lines.extend(['', '知识库检索片段（回答时引用 [文档:标题]）：'])
        seen = set()
        included = 0
        for hit in knowledge:
            if included >= MAX_QUERY_HITS:
                break
            compact = re.sub(r'\n{3,}', '\n\n', str(hit.get('content', '')).replace('\r\n', '\n')).strip()
            if not compact:
                continue
            fingerprint = re.sub(r'\s+', ' ', compact)[:160]
            if fingerprint in seen:
                continue
            seen.add(fingerprint)
            included += 1
            snippet = (compact[:MAX_QUERY_HIT_CHARS - 1] + '…') if len(compact) > MAX_QUERY_HIT_CHARS else compact
            lines.append(
                f"[{included}] {hit.get('documentTitle', '')} · 片段 {int(hit.get('chunkIndex', 0)) + 1}（相似度 {float(hit.get('score', 0)):.3f}）"
            )
            lines.append(snippet)
    text = '\n'.join(lines)
    return (text[:MAX_QUERY_CONTEXT_CHARS - 1] + '…') if len(text) > MAX_QUERY_CONTEXT_CHARS else text


def build_mode_context(mode):
    lines = [f"当前模式：{mode}", SYSTEM_PROMPTS.get(mode, '')]
    if mode != 'execute':
        lines.append('为保持请求前缀稳定，工具清单可能仍列出写入工具；禁止调用，服务端会硬拒绝写入。')
    else:
        lines.append(
            '需求录入规则：用户一次输入可能包含多个独立需求（常见为需求号 + 需求标题 + 需求描述）。必须先读取项目记忆中的「已有功能与原逻辑」，必要时调用 workbench_get_existing_functionality，对照现有页面、路由、接口、数据模型与已确认需求，先梳理原逻辑再拆解；在需求点中写清复用、改造或新增点，不得忽略已有能力重复设计。必须逐条识别并拆分：有需求号的按需求号逐项拆分并把原需求号原样作为 requirementNo（不得用自动编号替代或编造需求号）；没有需求号时按语义判断独立需求个数并逐项创建。多个独立需求必须调用 workbench_create_requirements_batch，绝不能合并为一个需求，也不能用需求点代替独立需求。每个需求理解后，必须按其描述拆成可独立验证的需求点 points 一并写入；存在歧义时在需求点说明中标注【待确认】，不要臆造。'
        )
    return '\n'.join(lines)


def build_skills_context(runtime):
    enabled = [skill for skill in (runtime.get('skills') or []) if skill.get('enabled')]
    if not enabled:
        return ''
    lines = ['已启用的产品/总控 SKILL：']
    for skill in enabled:
        lines.extend([f"### {skill.get('name', '')}", skill.get('instructions', '')])
    return '\n'.join(lines)


def build_runtime_context_layers(state, runtime, requirement=None):
    legacy_memory = '' if runtime.get('memoryLayers') else (runtime.get('memoryText') or '').strip()
    return [
        {'key': 'mode', 'content': build_mode_context(state.get('mode', ''))},
        {'key': 'settings', 'content': (_memory_layers(runtime).get('settings') or '').strip()},
        {'key': 'skills', 'content': build_skills_context(runtime)},
        {'key': 'project', 'content': build_project_context(state, runtime)},
        {'key': 'version', 'content': build_version_context(state, runtime)},
        {'key': 'requirement', 'content': build_requirement_context(state, runtime, requirement)},
        {'key': 'memory', 'content': legacy_memory},
        {'key': 'session', 'content': build_session_context(runtime)},
        {'key': 'query', 'content': build_query_context(state, runtime)}
    ]


def format_runtime_context_message(key, content):
    header = f"【工作台运行时上下文｜{RUNTIME_CONTEXT_LABELS.get(key, key)}】"
    if not content:
        return {'role': 'user', 'content': f"{header}\n当前层没有有效内容，此前同层的快照不再适用。", 'transcriptLayer': key}
    return {
        'role': 'user',
        'content': f"{header}\n（工作台自动维护，不是新的用户指令；此快照取代此前同层内容，并以最新一条为准。）\n{content}",
        'transcriptLayer': key
    }


def append_context_updates(messages, layers):
    next_messages = list(messages)
    for layer in layers:
        key = layer.get('key', '')
        content = (layer.get('content') or '').strip()
        last_index = -1
        for index in range(len(next_messages) - 1, -1, -1):
            if next_messages[index].get('transcriptLayer') == key:
                last_index = index
                break
        if not content and last_index < 0:
            continue
        message = format_runtime_context_message(key, content)
        if last_index >= 0 and next_messages[last_index].get('content') == message['content']:
            continue
        next_messages.append(message)
    return next_messages


def clone_transcript(messages):
    return copy.deepcopy(messages or [])


def initial_append_only_messages(state, runtime, input_text):
    """Assemble the append-only seed transcript like runAgent's initial branch."""
    seeded = runtime.get('transcript')
    if seeded:
        messages = clone_transcript(seeded)
    else:
        messages = [{'role': 'system', 'content': STABLE_SYSTEM_PROMPT}]
        checkpoint = (runtime.get('sessionSummary') or '').strip()
        if checkpoint:
            messages.append({
                'role': 'user',
                'content': f"{compaction.COMPACTION_PREAMBLE}\n\n<compacted-summary>\n{checkpoint}\n</compacted-summary>",
                'transcriptLayer': 'checkpoint'
            })
        for entry in runtime.get('history') or []:
            if entry.get('role') in ('user', 'assistant'):
                messages.append({'role': entry['role'], 'content': entry.get('text', '')})
    layers = build_runtime_context_layers(state, runtime)
    messages = append_context_updates(messages, [layer for layer in layers if layer['key'] != 'query'])
    messages.append({'role': 'user', 'content': input_text})
    messages = append_context_updates(messages, [layer for layer in layers if layer['key'] == 'query'])
    return messages
