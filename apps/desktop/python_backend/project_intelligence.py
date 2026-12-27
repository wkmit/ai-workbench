"""Deterministic project-intelligence helpers ported from projectIntelligence.ts.

These functions are deliberately model-free: they only summarize indexed code
evidence and match labels against requirement text.
"""
import datetime
import hashlib
import re

STOP_KEYWORDS = {
    "支持", "新增", "功能", "需求", "系统", "页面", "进行", "以及", "相关", "实现",
    "管理", "用户", "数据", "查询", "一个", "可以", "需要", "用于", "通过", "当前",
}


def iso_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def unique_limited(values, limit=20):
    result = []
    seen = set()
    for value in values:
        clean = str(value or "").strip()
        if not clean or clean in seen:
            continue
        seen.add(clean)
        result.append(clean)
        if len(result) >= limit:
            break
    return result


def clip(value, max_length):
    clean = str(value or "").strip()
    return clean[:max(0, max_length - 1)] + "…" if len(clean) > max_length else clean


def repository_scope_label(repository, units):
    unit_ids = repository.get("businessUnitIds") or []
    if not unit_ids:
        return "全项目"
    return "、".join(
        next((unit.get("name") for unit in units if unit.get("id") == unit_id), None) or "未知业务单元"
        for unit_id in unit_ids
    )


def describe_design_profile(profile):
    if not profile:
        return ""
    fields = [
        ("primaryColor", "主色"), ("accentColor", "辅助色"), ("backgroundColor", "背景"),
        ("surfaceColor", "表面"), ("textColor", "文字"), ("mutedColor", "次要文字"),
        ("borderColor", "边框"), ("sidebarColor", "侧边栏"), ("fontFamily", "字体"),
        ("borderRadius", "圆角"), ("layout", "布局"),
    ]
    return " · ".join(f"{label} {profile[key]}" for key, label in fields if profile.get(key))


def extract_match_keywords(text):
    normalized = re.sub(r"\s+", " ", str(text or "").lower())
    keywords = set()
    for match in re.finditer(r"[a-z0-9][a-z0-9_\-/]{1,}", normalized):
        word = match.group(0)
        if len(word) >= 2 and not re.fullmatch(r"\d+", word):
            keywords.add(word)
    for match in re.finditer(r"[\u4e00-\u9fff]{2,}", normalized):
        run = match.group(0)
        if len(run) <= 8:
            keywords.add(run)
        for index in range(len(run) - 1):
            bigram = run[index:index + 2]
            if bigram not in STOP_KEYWORDS:
                keywords.add(bigram)
    return keywords


def _score_label(label, keywords):
    if not label or not keywords:
        return 0
    lower = label.lower()
    return sum(2 if len(keyword) >= 3 else 1 for keyword in keywords if keyword in lower)


def match_existing_features(text, repositories, limit=24, requirements=None):
    requirements = requirements or []
    keywords = extract_match_keywords(text)
    if not keywords:
        return []
    matches = []
    seen = set()

    def push(kind, label, repository_id, repository_name, detail=None):
        clean_label = clip(label, 180)
        if not clean_label:
            return
        score = _score_label(clean_label, keywords)
        if detail:
            score += min(2, _score_label(detail, keywords))
        if score <= 0:
            return
        key = f"{kind}|{repository_id}|{clean_label.lower()}"
        if key in seen:
            return
        seen.add(key)
        item = {
            "kind": kind, "label": clean_label, "repositoryId": repository_id,
            "repositoryName": repository_name, "score": score,
        }
        if detail:
            item["detail"] = clip(detail, 220)
        matches.append(item)

    for repository in repositories:
        index = repository.get("index")
        if not index:
            continue
        push(
            "module", repository.get("name", ""), repository.get("id", ""), repository.get("name", ""),
            " · ".join(filter(None, [repository.get("module"), repository.get("description"), index.get("description")])),
        )
        for kind, key in (
            ("component", "components"), ("route", "routes"), ("api", "apis"),
            ("table", "tables"), ("flow", "coreFlows"),
        ):
            for label in index.get(key) or []:
                push(kind, label, repository.get("id", ""), repository.get("name", ""))
    for requirement in requirements:
        if not requirement.get("designLogic") and not requirement.get("designFlows"):
            continue
        label = requirement.get("title", "")
        score = _score_label(label, keywords) + _score_label(requirement.get("designLogic", ""), keywords)
        if score <= 0:
            continue
        key = f"requirement||{requirement.get('id', '')}"
        if key in seen:
            continue
        seen.add(key)
        flows = requirement.get("designFlows") or []
        detail = clip("；".join(filter(None, [
            requirement.get("designLogic", ""),
            "流程：" + " → ".join(flows[:6]) if flows else "",
        ])), 220)
        matches.append({
            "kind": "requirement", "label": label,
            "repositoryName": f"已有需求（{requirement.get('designStatus') or '待确认'}）",
            "detail": detail, "score": score,
        })
    matches.sort(key=lambda item: (-item["score"], item.get("repositoryName", "")))
    return matches[:max(1, int(limit or 24))]


def to_existing_functionality_repository(repository, scope):
    index = repository.get("index")
    result = {
        "id": repository.get("id"), "name": repository.get("name"),
        "module": repository.get("module") or "", "scope": scope,
        "indexed": bool(index),
        "description": (index or {}).get("description") or repository.get("description") or "",
        "routes": (index or {}).get("routes") or [],
        "apis": (index or {}).get("apis") or [],
        "tables": (index or {}).get("tables") or [],
        "components": (index or {}).get("components") or [],
        "coreFlows": (index or {}).get("coreFlows") or [],
        "frontendConstraints": (index or {}).get("frontendConstraints") or [],
    }
    if (index or {}).get("framework"):
        result["framework"] = index["framework"]
    if (index or {}).get("uiLibrary"):
        result["uiLibrary"] = index["uiLibrary"]
    if (index or {}).get("designProfile"):
        result["designProfile"] = index["designProfile"]
    return result


def describe_existing_feature_match(match):
    labels = {
        "module": "模块", "component": "页面/组件", "route": "路由", "api": "接口",
        "table": "数据模型", "flow": "现有链路", "requirement": "已有需求",
    }
    name = match.get("repositoryName") or ""
    return f"[{labels.get(match.get('kind'), match.get('kind', ''))}] {match.get('label', '')}" + (
        f"（{name}）" if name else ""
    )


def build_existing_functionality_summary(repositories, requirements):
    lines = []
    if not repositories:
        lines.append("尚未配置代码库。")
    elif not any(repo.get("indexed") for repo in repositories):
        lines.append("代码库尚未建立索引，暂无已有功能与原逻辑证据；请先加载代码记忆。")
    for repo in repositories:
        suffix = f" · {repo['module']}" if repo.get("module") else ""
        scope = f"（{repo['scope']}）" if repo.get("scope") else ""
        lines.append(f"### {repo.get('name', '')}{suffix}{scope}")
        if not repo.get("indexed"):
            lines.append("- 状态：尚未建立索引，无法引用已有功能。")
            continue
        tech = " · ".join(filter(None, [repo.get("framework"), repo.get("uiLibrary"), repo.get("description")])) or "未识别"
        lines.append(f"- 技术画像：{tech}")
        if repo.get("components"):
            lines.append("- 现有页面/组件：" + "、".join(repo["components"][:16]))
        if repo.get("routes"):
            lines.append("- 现有路由：" + "、".join(repo["routes"][:16]))
        if repo.get("apis"):
            lines.append("- 现有接口：" + "、".join(repo["apis"][:16]))
        if repo.get("tables"):
            lines.append("- 数据模型/表：" + "、".join(repo["tables"][:12]))
        if repo.get("coreFlows"):
            lines.append("- 现有功能链路：" + "；".join(repo["coreFlows"][:4]))
        if repo.get("frontendConstraints"):
            lines.append("- 前端约束：" + "；".join(repo["frontendConstraints"][:8]))
        profile_summary = describe_design_profile(repo.get("designProfile"))
        if profile_summary:
            lines.append(f"- 设计基线：{profile_summary}")
    with_logic = [item for item in requirements if item.get("designLogic") or item.get("designFlows")]
    if with_logic:
        lines.extend(["", "### 既有需求中的原逻辑与规则"])
        for item in with_logic[:12]:
            flows = item.get("designFlows") or []
            detail = "；".join(filter(None, [
                item.get("designLogic", ""),
                "流程：" + " → ".join(flows[:6]) if flows else "",
            ]))
            lines.append(
                f"- {item.get('title', '')}（{item.get('versionLabel', '')} · {item.get('designStatus', '待确认')}）：{detail}"
            )
    return clip("\n".join(lines), 7000)


def make_existing_functionality_snapshot(repositories, requirements, matches=None):
    return {
        "generatedAt": iso_now(),
        "summary": build_existing_functionality_summary(repositories, requirements),
        "repositories": repositories,
        "requirements": requirements,
        "matches": matches or [],
    }


def aggregate_design_profile(repositories):
    indexed = [repo for repo in repositories if repo.get("index")]
    frontend = [
        repo for repo in indexed
        if (repo.get("index") or {}).get("designProfile") or (repo.get("index") or {}).get("uiLibrary")
        or (repo.get("index") or {}).get("primaryColor") or (repo.get("index") or {}).get("frontendConstraints")
    ]
    candidates = frontend or indexed
    profile = {}
    color_tokens = []
    sources = []
    for repo in candidates:
        index = repo.get("index") or {}
        design = index.get("designProfile") or {}
        primary = design.get("primaryColor") or index.get("primaryColor")
        for src_key, dst_key in (
            ("accentColor", "accentColor"), ("backgroundColor", "backgroundColor"), ("surfaceColor", "surfaceColor"),
            ("textColor", "textColor"), ("mutedColor", "mutedColor"), ("borderColor", "borderColor"),
            ("sidebarColor", "sidebarColor"), ("fontFamily", "fontFamily"), ("borderRadius", "borderRadius"),
            ("layout", "layout"),
        ):
            if not profile.get(dst_key) and design.get(src_key):
                profile[dst_key] = design[src_key]
        if not profile.get("primaryColor") and primary:
            profile["primaryColor"] = primary
        if design.get("colorTokens"):
            color_tokens.extend(design["colorTokens"])
        source = {
            "id": repo.get("id"), "name": repo.get("name"), "module": repo.get("module") or "",
        }
        for key in ("framework", "uiLibrary", "primaryColor", "fontFamily", "borderRadius"):
            value = primary if key == "primaryColor" else (
                index.get(key) if key in ("framework", "uiLibrary") else design.get(key)
            )
            if value:
                source[key] = value
        sources.append(source)
    if color_tokens:
        profile["colorTokens"] = unique_limited(color_tokens, 16)
    return {"profile": profile, "sources": sources[:8]}


def build_prototype_references(text, repositories, limit=3):
    indexed = [repo for repo in repositories if repo.get("index")]
    if not indexed:
        return []
    frontend = [
        repo for repo in indexed
        if (repo.get("index") or {}).get("designProfile") or (repo.get("index") or {}).get("uiLibrary")
        or (repo.get("index") or {}).get("primaryColor") or (repo.get("index") or {}).get("frontendConstraints")
    ]
    candidates = frontend or indexed
    matches = match_existing_features(text, candidates, 60)
    scores = {}
    matched_labels = {}
    for match in matches:
        repo_id = match.get("repositoryId")
        if not repo_id:
            continue
        scores[repo_id] = scores.get(repo_id, 0) + match.get("score", 0)
        if match.get("kind") not in ("module", "requirement"):
            labels = matched_labels.setdefault(repo_id, [])
            if match.get("label") not in labels:
                labels.append(match.get("label"))
    frontend_first = sorted(
        candidates,
        key=lambda repo: 1 if (
            (repo.get("index") or {}).get("designProfile") or (repo.get("index") or {}).get("uiLibrary")
            or (repo.get("index") or {}).get("primaryColor")
        ) else 0,
        reverse=True,
    )
    ranked = sorted(frontend_first, key=lambda repo: -scores.get(repo.get("id"), 0))
    selected = ranked[:max(1, int(limit or 3))]
    result = []
    for repo in selected:
        index = repo.get("index") or {}
        matched = matched_labels.get(repo.get("id"), [])
        labels = matched[:5] if matched else (
            [f"页面 · {item}" for item in (index.get("components") or [])[:2]]
            + [f"路由 · {item}" for item in (index.get("routes") or [])[:2]]
        )
        matched_components = [label for label in matched if label in (index.get("components") or [])]
        matched_routes = [label for label in matched if label in (index.get("routes") or [])]
        matched_flows = [label for label in matched if label in (index.get("coreFlows") or [])]
        item = {
            "repositoryId": repo.get("id"), "repositoryName": repo.get("name"),
            "module": repo.get("module") or "", "score": scores.get(repo.get("id"), 0),
            "routes": (matched_routes or index.get("routes") or [])[:6],
            "components": (matched_components or index.get("components") or [])[:6],
            "flows": (matched_flows or index.get("coreFlows") or [])[:3],
            "labels": labels[:5],
        }
        for key in ("framework", "uiLibrary"):
            if index.get(key):
                item[key] = index[key]
        result.append(item)
    return result


def build_project_learning_evolution(input_value):
    """Deterministic evidence-bound memory/skill evolution (projectIntelligence.ts parity)."""
    now = input_value.get("now") or iso_now()
    repositories = input_value.get("repositories") or []
    requirement_details = input_value.get("requirements") or []
    confirmed = [detail for detail in requirement_details if detail.get("designStatus") == "已确认"]
    pending = [detail for detail in requirement_details if detail.get("designStatus") != "已确认"]
    design = aggregate_design_profile(repositories)
    stats = {
        "repositories": len(repositories),
        "indexedRepositories": sum(1 for repo in repositories if repo.get("index")),
        "frontendRepositories": sum(
            1 for source in design["sources"]
            if source.get("primaryColor") or source.get("uiLibrary") or source.get("fontFamily")
        ),
        "requirements": len(requirement_details),
        "confirmedRequirements": len(confirmed),
        "documents": len(input_value.get("documents") or []),
        "routes": sum(len((repo.get("index") or {}).get("routes") or []) for repo in repositories),
        "apis": sum(len((repo.get("index") or {}).get("apis") or []) for repo in repositories),
        "tables": sum(len((repo.get("index") or {}).get("tables") or []) for repo in repositories),
        "components": sum(len((repo.get("index") or {}).get("components") or []) for repo in repositories),
    }
    snapshot_repositories = [
        to_existing_functionality_repository(repo, repository_scope_label(repo, input_value.get("units") or []))
        for repo in repositories
    ]
    existing_summary = build_existing_functionality_summary(snapshot_repositories, [{
        "id": detail.get("id"), "title": detail.get("title"), "versionLabel": detail.get("versionLabel"),
        "designStatus": detail.get("designStatus"), "designLogic": detail.get("designLogic"),
        "designFlows": detail.get("designFlows") or [],
    } for detail in requirement_details])
    iteration = input_value.get("iteration") or 1
    memory_lines = [
        f"# 项目学习记忆（自动迭代 · 第 {iteration} 版）", "",
        f"> 生成时间：{now}",
        f"> 证据：代码库 {stats['repositories']} 个（已索引 {stats['indexedRepositories']} 个、前端 {stats['frontendRepositories']} 个）、"
        f"需求 {stats['requirements']} 条（已确认 {stats['confirmedRequirements']} 条）、文档 {stats['documents']} 份。",
        "> 本记忆由工作台根据代码库索引、需求与已确认设计自动迭代生成；只将已确认设计作为业务规则，草稿一律保留【待确认】。",
        "", "## 一、现有功能与原逻辑（复用优先）", existing_summary, "", "## 二、已确认业务规则",
    ]
    if confirmed:
        for detail in confirmed[:10]:
            points = "、".join(point.get("title") or "" for point in (detail.get("points") or [])[:5])
            flows = detail.get("designFlows") or []
            rule = "；".join(filter(None, [
                detail.get("designLogic") or "",
                f"关键流程 {' → '.join(flows[:7])}" if flows else "",
                f"要点 {points}" if points else "",
            ])) or detail.get("summary") or "已确认设计"
            memory_lines.append(f"- 「{detail.get('title', '')}」：{clip(rule, 420)}")
    else:
        memory_lines.append("尚无已确认设计。请勿将需求草稿当作确定规则；先完成设计确认后再作为项目规则复用。")
    memory_lines.extend(["", "## 三、前端设计基线（原型与 UI 需求必须遵循）"])
    design_summary = describe_design_profile(design["profile"])
    if design_summary:
        memory_lines.append(f"- 设计令牌：{design_summary}")
        memory_lines.append("- 风格来源：" + "、".join(
            f"{item.get('name', '')}{'（' + item['module'] + '）' if item.get('module') else ''}"
            f"{' / ' + item['uiLibrary'] if item.get('uiLibrary') else ''}" for item in design["sources"]
        ))
        constraints = unique_limited(
            [constraint for repo in repositories for constraint in ((repo.get("index") or {}).get("frontendConstraints") or [])], 14
        )
        if constraints:
            memory_lines.append("- 前端约束：" + "；".join(constraints))
        components = unique_limited(
            [component for repo in repositories for component in ((repo.get("index") or {}).get("components") or [])], 20
        )
        if components:
            memory_lines.append("- 可复用现有页面/组件：" + "、".join(components))
        reference = build_prototype_references(" ".join(
            f"{item.get('title', '')} {item.get('summary', '')} {item.get('designLogic', '')} {' '.join(item.get('designFlows') or [])}"
            for item in requirement_details
        ), repositories, 3)
        if reference:
            memory_lines.append("- 原型参考已有功能：" + "；".join(
                f"{item.get('repositoryName', '')}：{'、'.join(item.get('labels') or []) or '现有页面结构'}" for item in reference
            ))
    else:
        memory_lines.append("尚未索引到带前端信号的代码库；原型沿用默认界面基线并显式标注假设，加载前端代码库后自动迭代。")
    memory_lines.extend([
        "", "## 四、自迭代工作规则",
        "1. 需求拆解、需求分析、BRP/PRD 与原型生成前，先查阅「现有功能与原逻辑」，明确标注「复用 / 改造 / 新增」，不重复设计已有功能。",
        "2. 生成原型时先匹配相似已有功能，复用前端代码库的主色、字体、圆角、布局和组件习惯；生成后按设计基线自检并迭代修正。",
        "3. 仅「已确认业务规则」可作为确定事实；草稿、假设与缺失信息一律标【待确认】，不得编造页面、接口、数据表或字段。",
        "4. 代码库、需求与已确认设计变化后，工作台自动重新生成学习记忆，并仅优化内置技能的项目补充层；自定义技能不会被自动修改。人工设定与已确认基线优先于本记忆。",
        "", "## 五、待确认与准备度",
    ])
    if pending:
        memory_lines.append(
            f"- 待确认设计的需求 {len(pending)} 条：{'、'.join(item.get('title') or '' for item in pending[:8])}。这些需求尚不能作为项目规则。"
        )
    elif requirement_details:
        memory_lines.append("- 当前需求设计均已确认，可作为后续需求复用的规则依据。")
    else:
        memory_lines.append("- 尚无需求证据；录入并设计需求后将自动补充业务规则。")
    unindexed = [repo for repo in repositories if not repo.get("index")]
    if unindexed:
        memory_lines.append(
            f"- 尚未建立索引的代码库 {len(unindexed)} 个：{'、'.join(repo.get('name', '') for repo in unindexed[:8])}。加载代码记忆后再引用其原逻辑。"
        )
    if not design["sources"]:
        memory_lines.append("- 尚未识别到前端代码库设计基线；建议为前端仓库建立索引。")
    if not pending and not unindexed and design["sources"]:
        memory_lines.append("- 当前准备度良好：可复用前端设计基线与已确认需求规则。")

    addendum_end = "<!-- SELF_EVOLUTION_ADDENDUM_END -->"

    def addendum_header(role):
        return [
            "<!-- SELF_EVOLUTION_ADDENDUM_START -->",
            f"## 项目自学习补充 · 自动迭代第 {iteration} 版（{role}）",
            "> 由工作台根据当前项目代码库索引、需求与已确认设计自动生成；仅内置技能可通过自我迭代更新，本节内容不可手动编辑。",
        ]

    confirmed_rule_lines = []
    for detail in confirmed[:6]:
        flows = detail.get("designFlows") or []
        rule = "；".join(filter(None, [
            detail.get("designLogic") or "",
            f"关键流程 {' → '.join(flows[:6])}" if flows else "",
        ])) or detail.get("summary") or "已确认设计"
        confirmed_rule_lines.append(f"- 「{detail.get('title', '')}」：{clip(rule, 260)}")
    confirmed_rule_block = confirmed_rule_lines or ["- 尚无已确认设计；需求草稿与待确认内容只可作线索，必须标注【待确认】，不得当作确定规则。"]
    pending_titles = "、".join(detail.get("title") or "" for detail in pending[:6])
    pending_line = (
        f"- 待确认设计的需求（不可作为已确认规则）：{pending_titles}{' 等' if len(pending) > 6 else ''}" if pending else ""
    )
    unindexed_line = (
        f"- 尚未建立索引的代码库：{'、'.join(repo.get('name', '') for repo in unindexed[:6])}；引用前须先加载记忆或标注【待确认】。"
        if unindexed else ""
    )
    reference_text = " ".join(
        f"{item.get('title', '')} {item.get('summary', '')} {item.get('designLogic', '')} {' '.join(item.get('designFlows') or [])}"
        for item in requirement_details
    )
    reference_features = build_prototype_references(reference_text, repositories, 3)
    reference_line = (
        "- 相似已有功能参考：" + "；".join(
            f"{item.get('repositoryName', '')}（{'、'.join((item.get('labels') or [])[:4]) or '现有页面结构'}）"
            for item in reference_features
        ) if reference_features else "- 尚无已索引前端代码库可参考；沿用默认风格并显式标注假设。"
    )
    design_line = (
        f"- 设计令牌：{design_summary}" + (
            "；来源：" + "、".join(
                f"{item.get('name', '')}{' / ' + item['uiLibrary'] if item.get('uiLibrary') else ''}" for item in design["sources"]
            ) if design["sources"] else ""
        ) if design_summary else "- 尚无带前端信号的代码库设计基线；沿用默认风格并显式标注假设。"
    )
    constraint_list = unique_limited(
        [constraint for repo in repositories for constraint in ((repo.get("index") or {}).get("frontendConstraints") or [])], 12
    )
    constraint_line = "- 现有前端约束：" + "；".join(constraint_list) if constraint_list else ""
    repo_anchor_lines = []
    for repo in snapshot_repositories[:6]:
        module = f"（{repo.get('module')}）" if repo.get("module") else ""
        if not repo.get("indexed"):
            repo_anchor_lines.append(f"- {repo.get('name', '')}{module}：尚未索引，暂不能引用其原逻辑。")
            continue
        tech = " / ".join(filter(None, [repo.get("framework"), repo.get("uiLibrary")])) or "技术栈未识别"
        flows = repo.get("coreFlows") or []
        repo_anchor_lines.append(
            f"- {repo.get('name', '')}{module}［{repo.get('scope', '')}］：{tech}；"
            f"页面/组件：{'、'.join((repo.get('components') or [])[:6]) or '暂无'}；"
            f"路由：{'、'.join((repo.get('routes') or [])[:6]) or '暂无'}；"
            f"接口：{'、'.join((repo.get('apis') or [])[:5]) or '暂无'}；"
            f"数据模型：{'、'.join((repo.get('tables') or [])[:5]) or '暂无'}"
            + (f"；已有链路：{clip(flows[0] or '', 150)}" if flows else "")
        )
    if not repo_anchor_lines:
        repo_anchor_lines.append("- 尚未配置代码库；依据代码的判断必须先声明证据缺口并标注【待确认】。")
    compact_repo_lines = []
    for repo in snapshot_repositories[:5]:
        module = f"（{repo.get('module')}）" if repo.get("module") else ""
        if repo.get("indexed"):
            compact_repo_lines.append(
                f"- {repo.get('name', '')}{module}：页面/组件 {'、'.join((repo.get('components') or [])[:4]) or '暂无'}；"
                f"路由 {'、'.join((repo.get('routes') or [])[:4]) or '暂无'}；接口 {'、'.join((repo.get('apis') or [])[:4]) or '暂无'}；"
                f"数据模型 {'、'.join((repo.get('tables') or [])[:4]) or '暂无'}"
            )
        else:
            compact_repo_lines.append(f"- {repo.get('name', '')}：尚未索引，不能引用其原逻辑。")
    if not compact_repo_lines:
        compact_repo_lines.append("- 尚未配置代码库；须声明缺少代码证据的假设。")

    def addendum(lines):
        return clip("\n".join(line for line in lines if line), 4300) + "\n" + addendum_end

    skill_addenda = {
        "requirement-analysis": addendum([
            *addendum_header("需求文档与设计"), "",
            "### 现有功能与原逻辑（拆解与分析前必须核对）", *repo_anchor_lines, unindexed_line, "",
            "### 已确认业务规则", *confirmed_rule_block, pending_line, "",
            "### 前端设计基线", design_line, constraint_line, reference_line, "",
            "### 本轮自我迭代要求",
            "- 拆解需求、AI 重新分析与设计影响范围前先对照以上现有功能与原逻辑，明确写出「复用 / 改造 / 新增」及依据，不重复建设已有能力。",
            "- 复用现有入口、字段、接口与流程命名；与既有逻辑冲突时列出影响并标【待确认】，不静默覆盖。",
            "- 前端/原型相关需求必须遵循以上前端设计基线，优先参考相似已有功能。",
        ]),
        "brp-writing": addendum([
            *addendum_header("BRP 撰写与评审"), "",
            "### 本项目 As-Is 基线（写 BRP 前必须核对）", *compact_repo_lines, unindexed_line, "",
            "### 已确认业务规则", *confirmed_rule_block, pending_line, design_line, "",
            "### 本轮自我迭代要求",
            "- 先写「现有功能与原逻辑（As-Is）」，再写目标范围（To-Be）；逐条标注复用/改造/新增边界及引用依据。",
            "- 不把草稿需求或待确认设计当作事实；与已确认规则冲突时列出冲突与影响。",
        ]),
        "prd-writing": addendum([
            *addendum_header("PRD 撰写与评审"), "",
            "### 本项目功能与设计基线（写 PRD 前必须核对）", *compact_repo_lines, unindexed_line, "",
            "### 已确认业务规则", *confirmed_rule_block, pending_line, design_line, constraint_line, reference_line, "",
            "### 本轮自我迭代要求",
            "- 功能需求先写清复用的现有页面/接口/数据模型与改造点，再补充新增逻辑；禁止重复设计已有能力。",
            "- 页面与交互章节须对照前端设计基线与已有功能参考，保留迭代得分与对照说明。",
        ]),
        "prototype-design": addendum([
            *addendum_header("原型设计与走查"), "",
            "### 前端设计基线（生成原型必须应用）", design_line, constraint_line, reference_line, "",
            "### 已确认业务规则（原型需覆盖）", *confirmed_rule_block, pending_line, "",
            "### 原型自迭代要求",
            "- 生成前匹配最相似的已有功能，沿用其页面结构、导航、组件和文案习惯；不得用通用模板覆盖现有项目风格。",
            "- 按「生成 → 对照设计基线与已有功能自检 → 修正 → 复核」迭代，检查主色、背景、表面、边框、字体、圆角、已有功能对照、键盘焦点可见与减少动效。",
            "- 每轮保留评分与优化点；缺少前端代码库证据时明确声明假设，不编造字段、页面或接口。",
        ]),
        "control-project-ops": addendum([
            *addendum_header("总控：项目与版本操作"),
            f"- 当前证据：代码库 {stats['repositories']} 个（已索引 {stats['indexedRepositories']} 个）、需求 {stats['requirements']} 条（已确认 {stats['confirmedRequirements']} 条）、文档 {stats['documents']} 份。",
            "- 调整业务单元或代码库关联范围时保持版本适用范围一致；代码库或需求变化会自动触发学习记忆与内置技能迭代，不要手动编辑或删除内置技能。",
        ]),
        "control-requirement-ops": addendum([
            *addendum_header("总控：需求与需求点操作"),
            "- 创建/拆解需求前先读取「已有功能与原逻辑」并调用 workbench_get_existing_functionality；在需求点中写清复用的现有页面、路由、接口、数据模型与改造/新增点。",
            *confirmed_rule_block[:4], pending_line,
        ]),
        "control-prd-doc-ops": addendum([
            *addendum_header("总控：PRD 与项目文档操作"),
            "- 生成或更新 PRD、文档前先对照「已有功能与原逻辑」与前端设计基线，引用证据并标注【待确认】；禁止把草稿当成已确认事实。",
            design_line, *confirmed_rule_block[:4], pending_line,
        ]),
    }
    def _defined(value):
        """JS JSON.stringify omits undefined keys; Python uses None for those."""
        return {key: item for key, item in value.items() if item is not None}

    fingerprint_payload = {
        "projectName": input_value.get("projectName"),
        "repositories": [_defined({
            "id": repo.get("id"), "name": repo.get("name"), "module": repo.get("module"),
            "branch": repo.get("branch"), "unitIds": repo.get("businessUnitIds"), "enabled": repo.get("enabled"),
            "lastIndexedAt": repo.get("lastIndexedAt"),
            "index": _defined({
                "framework": (repo.get("index") or {}).get("framework"),
                "uiLibrary": (repo.get("index") or {}).get("uiLibrary"),
                "description": (repo.get("index") or {}).get("description"),
                "routes": (repo.get("index") or {}).get("routes"),
                "apis": (repo.get("index") or {}).get("apis"),
                "tables": (repo.get("index") or {}).get("tables"),
                "components": (repo.get("index") or {}).get("components"),
                "coreFlows": (repo.get("index") or {}).get("coreFlows"),
                "frontendConstraints": (repo.get("index") or {}).get("frontendConstraints"),
                "designProfile": (repo.get("index") or {}).get("designProfile"),
            }) if repo.get("index") else None,
        }) for repo in repositories],
        "requirements": [_defined({
            "id": detail.get("id"), "title": detail.get("title"), "summary": detail.get("summary"),
            "versionLabel": detail.get("versionLabel"), "businessUnitId": detail.get("businessUnitId"),
            "designStatus": detail.get("designStatus"), "refineStatus": detail.get("refineStatus"),
            "points": [f"{point.get('title')}:{point.get('detail')}" for point in detail.get("points") or []],
            "designLogic": detail.get("designLogic"), "designFlows": detail.get("designFlows"),
            "designImpacts": detail.get("designImpacts"),
        }) for detail in requirement_details],
        "documents": [f"{doc.get('type')}:{doc.get('title')}" for doc in input_value.get("documents") or []],
    }
    return {
        "memoryContent": clip("\n".join(memory_lines), 8000),
        "skillInstructions": skill_addenda.get("requirement-analysis") or "",
        "skillAddenda": skill_addenda,
        "stats": stats,
        "evidenceFingerprint": evidence_fingerprint(fingerprint_payload),
    }


def evidence_fingerprint(payload):
    return hashlib.sha256(
        __import__("json").dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()[:24]
