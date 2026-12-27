"""Deterministic code-repository scanner ported from codeIndex.ts."""
import json
import os
import pathlib
import re
import shutil
import subprocess

from project_intelligence import describe_design_profile

IGNORE_DIRS = {
    "node_modules", ".git", ".svn", ".hg", "dist", "out", "build", "release", "coverage",
    ".next", ".nuxt", ".output", ".workbench", ".idea", ".vscode", "target", "bin", "obj",
    "vendor", "__pycache__", ".cache", "tmp", "temp",
}
SOURCE_EXTENSIONS = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".json", ".md", ".mdx",
    ".yml", ".yaml", ".css", ".scss", ".less", ".html", ".htm", ".sql", ".prisma",
    ".py", ".java", ".go", ".cs", ".php", ".rb",
}
MAX_FILES = 600
MAX_FILE_SIZE = 420 * 1024


def _unique(values, limit=80):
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


def _normalize_color(value):
    cleaned = re.sub(r"!important", "", str(value or ""), flags=re.I).strip()
    match = re.search(r"#[0-9a-fA-F]{3,8}\b", cleaned)
    if match:
        return match.group(0).lower()
    if re.fullmatch(r"(?:rgb|hsl)a?\([^)]+\)", cleaned, flags=re.I):
        return cleaned
    return None


def _is_vivid_color(value):
    match = re.match(r"^#([0-9a-f]{3,8})$", str(value or ""), flags=re.I)
    if not match:
        return False
    hex_value = match.group(1)
    expanded = "".join(char + char for char in hex_value) if len(hex_value) <= 4 else hex_value
    if len(expanded) < 6:
        return False
    try:
        red, green, blue = (int(expanded[index:index + 2], 16) for index in (0, 2, 4))
    except ValueError:
        return False
    maximum, minimum = max(red, green, blue), min(red, green, blue)
    return maximum - minimum > 24 and maximum < 250 and minimum < 238


def _find_design_variable(variables, patterns, color=False, exclude=None):
    for pattern in patterns:
        for name, raw_value in variables.items():
            if not pattern.search(name) or (exclude and exclude.search(name)):
                continue
            value = _normalize_color(raw_value) if color else raw_value
            if value:
                return value
    return None


def walk_files(root):
    files = []
    queue = [(str(root), 0)]
    while queue and len(files) < MAX_FILES:
        directory, depth = queue.pop(0)
        try:
            # Preserve the filesystem enumeration order, matching fs.readdir/Node.
            entries = list(os.scandir(directory))
        except Exception:
            continue
        for entry in entries:
            if len(files) >= MAX_FILES:
                break
            name = entry.name
            if name in IGNORE_DIRS:
                continue
            if name.startswith(".") and name != ".env.example":
                continue
            if entry.is_dir(follow_symlinks=False):
                if depth < 5:
                    queue.append((entry.path, depth + 1))
                continue
            if not entry.is_file(follow_symlinks=False):
                continue
            if os.path.splitext(name)[1].lower() not in SOURCE_EXTENSIONS:
                continue
            files.append(entry.path)
    return files


def _read(path, limit=None):
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        return handle.read(limit) if limit is not None else handle.read()


def scan_code_repository(root_path):
    root = pathlib.Path(root_path).resolve()
    if not root.is_dir():
        raise ValueError("代码库路径不是目录")
    package_name = description = framework = ui_library = None
    scripts = []
    stack = []
    frontend_constraints = []
    deps = {}
    try:
        package = json.loads(_read(root / "package.json"))
        package_name = package.get("name")
        description = package.get("description")
        scripts = [f"{key}: {value}" for key, value in (package.get("scripts") or {}).items()]
        deps = {**(package.get("dependencies") or {}), **(package.get("devDependencies") or {})}
        has = lambda name: name in deps
        if has("electron") and has("react"):
            framework = "Electron + React"
        elif has("next"):
            framework = "Next.js"
        elif has("nuxt"):
            framework = "Nuxt"
        elif has("vue"):
            framework = "Vue"
        elif has("react"):
            framework = "React"
        elif has("electron"):
            framework = "Electron"
        if has("antd"):
            ui_library = "Ant Design"
        elif has("element-plus"):
            ui_library = "Element Plus"
        elif has("@arco-design/web-react"):
            ui_library = "Arco Design"
        elif has("@mui/material"):
            ui_library = "MUI"
        elif has("tailwindcss"):
            ui_library = "Tailwind CSS"
        if has("electron"):
            stack.append("Electron")
        if has("next"):
            stack.append("Next.js")
        elif has("nuxt"):
            stack.append("Nuxt")
        elif has("vue"):
            stack.append("Vue")
        elif has("react"):
            stack.append("React")
        if has("typescript"):
            stack.append("TypeScript")
        styling = (
            "Tailwind CSS" if has("tailwindcss") else "Sass" if has("sass") else "Less" if has("less")
            else "styled-components" if has("styled-components") else "Emotion" if has("@emotion/react") else ""
        )
        state = (
            "Zustand" if has("zustand") else "Redux" if has("@reduxjs/toolkit") or has("redux")
            else "MobX" if has("mobx") else "Pinia" if has("pinia") else "Vuex" if has("vuex")
            else "TanStack Query" if has("@tanstack/react-query") else "SWR" if has("swr") else ""
        )
        router = (
            "React Router" if has("react-router-dom") else "Next.js 路由" if has("next")
            else "Vue Router" if has("vue-router") else "Angular Router" if has("@angular/router") else ""
        )
        build = (
            "electron-vite" if has("electron-vite") else "Vite" if has("vite") else "Webpack" if has("webpack")
            else "Next.js" if has("next") else "Nuxt" if has("nuxt") else "Rollup" if has("rollup") else ""
        )
        test = (
            "Vitest" if has("vitest") else "Jest" if has("jest") else "Playwright" if has("@playwright/test")
            else "Cypress" if has("cypress") else ""
        )
        for item in (styling, state, router, build, test):
            if item:
                stack.append(item)
        if framework:
            frontend_constraints.append(f"框架：{framework}")
        if ui_library:
            frontend_constraints.append(f"UI 库：{ui_library}")
        if styling:
            frontend_constraints.append(f"样式体系：{styling}")
        elif any(re.search(r"\.(css|scss|less)$", item, flags=re.I) for item in walk_files(root)):
            frontend_constraints.append("样式体系：原生 CSS / CSS Modules")
        if state:
            frontend_constraints.append(f"状态管理：{state}")
        if router:
            frontend_constraints.append(f"路由：{router}")
        if build:
            frontend_constraints.append(f"构建：{build}")
        if test:
            frontend_constraints.append(f"测试：{test}")
        if has("typescript"):
            frontend_constraints.append("语言：TypeScript，改动需通过类型检查")
        if has("tailwindcss"):
            frontend_constraints.append("样式约束：优先使用项目 Tailwind/CSS 变量，不要另起视觉体系")
    except Exception:
        pass
    absolute_files = walk_files(root)
    files = [os.path.relpath(file, root).replace("\\", "/") for file in absolute_files]
    module_counts = {}
    for file in files:
        parts = file.split("/")
        key = f"{parts[0]}/{parts[1]}" if len(parts) > 2 else parts[0]
        module_counts[key] = module_counts.get(key, 0) + 1
    modules = [
        f"{name}（{count} 个文件）"
        for name, count in sorted(module_counts.items(), key=lambda item: -item[1])[:40]
    ]
    routes, apis, tables, components = {}, {}, {}, {}
    primary_color = None
    readme = ""
    design_variables = {}
    color_frequency = {}
    radius_frequency = {}
    detected_font_family = ""
    saw_sidebar = False
    saw_topbar = False
    for absolute in absolute_files:
        relative = os.path.relpath(absolute, root).replace("\\", "/")
        base_name = os.path.basename(relative)
        if re.fullmatch(r"readme(\.md|\.mdx|\.txt)?", base_name, flags=re.I):
            try:
                readme = _read(absolute, 1800)
            except Exception:
                pass
            continue
        if not re.search(r"\.(ts|tsx|js|jsx|mjs|cjs|vue|css|scss|less|py|go|java)$", relative, flags=re.I):
            continue
        try:
            if os.path.getsize(absolute) > MAX_FILE_SIZE:
                continue
            content = _read(absolute)
        except Exception:
            continue
        if not primary_color:
            match = re.search(r"--(?:brand|primary)(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,8})", content)
            if match:
                primary_color = match.group(1)
        for match in re.finditer(r"--([a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)", content):
            name = match.group(1).lower()
            value = match.group(2).strip()
            if not name or not value or len(value) > 180 or re.search(r"var\(", value, flags=re.I):
                continue
            design_variables.setdefault(name, value)
        if re.search(r"\.(css|scss|less|vue|html?)$", relative, flags=re.I) or re.search(r"\.(tsx|jsx)$", relative, flags=re.I):
            for match in re.finditer(r"#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b", content):
                color = match.group(0).lower()
                color_frequency[color] = color_frequency.get(color, 0) + 1
            if not detected_font_family:
                font_match = re.search(r"font-family\s*:\s*([^;}{]+)", content, flags=re.I)
                candidate = re.sub(r"!important", "", font_match.group(1), flags=re.I).strip() if font_match else ""
                if candidate and len(candidate) <= 160 and not re.search(r"var\(", candidate, flags=re.I):
                    detected_font_family = candidate
            for match in re.finditer(r"border-radius\s*:\s*([^;}{]+)", content, flags=re.I):
                first = re.sub(r"!important", "", match.group(1), flags=re.I).strip().split()
                first_value = first[0] if first else ""
                if not first_value or "var(" in first_value or first_value == "50%" or len(first_value) > 16:
                    continue
                if re.match(r"^(?:\d+(?:\.\d+)?(?:px|rem|em|%)|0)$", first_value):
                    radius_frequency[first_value] = radius_frequency.get(first_value, 0) + 1
            if not saw_sidebar and re.search(
                r"(?:class(?:Name)?\s*=\s*[\"'`][^\"'`]*(?:sidebar|sider|side-nav|app-side)|\bel-aside\b|<aside\b)", content, flags=re.I
            ):
                saw_sidebar = True
            if not saw_topbar and re.search(
                r"(?:class(?:Name)?\s*=\s*[\"'`][^\"'`]*(?:topbar|top-bar|header-bar|app-header)|\bel-header\b|\b<a-layout-header\b)", content, flags=re.I
            ):
                saw_topbar = True
        for match in re.finditer(r"['\"`](/[a-zA-Z0-9_\-/:{}]*[a-zA-Z0-9_\-}]?)['\"`]", content):
            value = match.group(1)
            if 1 < len(value) < 100 and not value.startswith("//"):
                routes[value] = True
        for match in re.finditer(r"(?:fetch|axios\.(?:get|post|put|delete|patch)|request)\s*\(\s*['\"`]([^'\"`]+)['\"`]", content):
            apis[match.group(1)] = True
        for match in re.finditer(r"(?:GET|POST|PUT|DELETE|PATCH)\s+['\"`](/[^'\"`]+)['\"`]", content):
            apis[f"{match.group(0).split()[0]} {match.group(1)}"] = True
        for match in re.finditer(r"ipcMain\.(?:handle|on)\(\s*['\"`]([^'\"`]+)['\"`]", content):
            apis[f"ipc:{match.group(1)}"] = True
        for match in re.finditer(r"CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([a-zA-Z0-9_]+)", content, flags=re.I):
            tables[match.group(1)] = True
        for match in re.finditer(r"^(?:export\s+)?(?:interface|type|class)\s+([A-Z][a-zA-Z0-9_]+)", content, flags=re.M):
            tables[match.group(1)] = True
        if re.search(r"\.(tsx|jsx|vue)$", relative, flags=re.I):
            component = os.path.splitext(os.path.basename(relative))[0]
            if re.search(r"components?|pages?|views?", relative, flags=re.I) or re.match(r"^[A-Z]", component):
                components[component] = True
    sorted_colors = [key for key, _ in sorted(color_frequency.items(), key=lambda item: -item[1])]
    variable_primary = _find_design_variable(design_variables, [
        re.compile(r"^(?:color[-_])?primary(?:[-_]|$)"), re.compile(r"^(?:brand|theme|main)(?:[-_]|$)")
    ], color=True, exclude=re.compile(r"light|dark|hover|disabled|bg|background|text|border|soft|muted|contrast"))
    resolved_primary = primary_color or variable_primary or next((color for color in sorted_colors if _is_vivid_color(color)), None)
    if resolved_primary:
        primary_color = resolved_primary
    variable_radius = _find_design_variable(design_variables, [
        re.compile(r"^(?:radius|border-radius|rounded)(?:[-_]|$)"), re.compile(r"^(?:radius-base|border-radius-base)$")
    ])
    radius_values = list(radius_frequency.items())
    mode_radius = max(radius_values, key=lambda item: item[1])[0] if radius_values else ""
    design_profile = {
        "primaryColor": primary_color,
        "accentColor": _find_design_variable(design_variables, [re.compile(r"^(?:color[-_])?accent(?:[-_]|$)"), re.compile(r"^(?:color[-_])?secondary(?:[-_]|$)")], color=True, exclude=re.compile(r"bg|background|text|border|hover|disabled|soft")),
        "backgroundColor": _find_design_variable(design_variables, [re.compile(r"^background(?:[-_]color)?$"), re.compile(r"^(?:page|body|app|canvas|layout)[-_]bg$"), re.compile(r"^bg(?:[-_]|$)"), re.compile(r"background")], color=True, exclude=re.compile(r"gradient|image|overlay|mask|blur|hover|active|placeholder|disabled|input|opacity")),
        "surfaceColor": _find_design_variable(design_variables, [re.compile(r"^(?:surface|card[-_]bg|panel[-_]bg|color[-_]bg[-_]container|bg[-_]surface)(?:[-_]|$)"), re.compile(r"surface"), re.compile(r"(?:card|panel)[-_]bg")], color=True, exclude=re.compile(r"hover|active|border|line|shadow|muted|text|placeholder|input|disabled")),
        "textColor": _find_design_variable(design_variables, [re.compile(r"^(?:color[-_])?text(?:[-_]|$)"), re.compile(r"^(?:ink|foreground|title[-_]color)(?:[-_]|$)")], color=True, exclude=re.compile(r"muted|secondary|sub|light|placeholder|disabled|inverse|hover|link|brand|primary")),
        "mutedColor": _find_design_variable(design_variables, [re.compile(r"muted"), re.compile(r"secondary|subtext|sub[-_]text|text[-_]2")], color=True, exclude=re.compile(r"bg|background|border|line|button|hover")),
        "borderColor": _find_design_variable(design_variables, [re.compile(r"^border(?:[-_]|$)"), re.compile(r"^line(?:[-_]|$)"), re.compile(r"divider")], color=True, exclude=re.compile(r"radius|width|style|hover|focus|active|error|danger")),
        "sidebarColor": _find_design_variable(design_variables, [re.compile(r"^(?:sidebar|sider|aside)(?:[-_]|$)"), re.compile(r"side[-_]bg")], color=True, exclude=re.compile(r"text|border|hover|active|width|shadow")),
        "fontFamily": _find_design_variable(design_variables, [re.compile(r"^(?:font[-_]?family|font[-_]?sans|font[-_]?base|body[-_]?font|font)$")]) or detected_font_family or None,
        "borderRadius": ((variable_radius.split()[0] if variable_radius else "") or mode_radius or "")[:20] or None,
        "layout": ("mixed" if saw_topbar else "sidebar") if saw_sidebar else ("topbar" if saw_topbar else None),
    }
    color_tokens = _unique([resolved_primary or "", *sorted_colors], 16)
    if color_tokens:
        design_profile["colorTokens"] = color_tokens
    design_profile = {key: value for key, value in design_profile.items() if value not in (None, "")}
    has_design_profile = bool(design_profile)
    entry_files = [file for file in files if re.search(
        r"(^|/)(src/)?(main|index|app|electron|preload)\.[cm]?[jt]sx?$", file, flags=re.I
    )][:20]
    route_list, api_list, table_list, component_list = list(routes), list(apis), list(tables), list(components)
    core_flows = [item for item in [
        f"页面路由 {len(route_list)} 个：{'、'.join(_unique(route_list, 20))}" if route_list else "",
        f"接口调用 {len(api_list)} 个：{'、'.join(_unique(api_list, 20))}" if api_list else "",
        f"数据表/模型 {len(table_list)} 个：{'、'.join(_unique(table_list, 20))}" if table_list else "",
        f"页面/组件 {len(component_list)} 个：{'、'.join(_unique(component_list, 20))}" if component_list else "",
    ] if item]
    architecture = [item for item in [
        f"框架：{framework}" if framework else "",
        f"UI 库：{ui_library}" if ui_library else "",
        f"技术栈：{'、'.join(_unique(stack, 16))}" if stack else "",
        f"主色：{primary_color}" if primary_color else "",
        f"设计基线：{describe_design_profile(design_profile)}" if has_design_profile else "",
        f"主要模块：{'、'.join(modules[:12])}" if modules else "",
        f"关键入口：{'、'.join(entry_files)}" if entry_files else "",
        f"脚本：{'；'.join(scripts)}" if scripts else "",
    ] if item]
    result = {
        "fileCount": len(files), "modules": modules, "routes": _unique(route_list, 80),
        "apis": _unique(api_list, 80), "tables": _unique(table_list, 60),
        "components": _unique(component_list, 80), "readme": readme,
        "stack": _unique(stack, 20), "frontendConstraints": _unique(frontend_constraints, 16),
        "architecture": architecture, "coreFlows": core_flows, "entryFiles": entry_files,
        "scripts": scripts,
    }
    for key, value in (
        ("packageName", package_name), ("description", description), ("framework", framework),
        ("uiLibrary", ui_library), ("primaryColor", primary_color),
    ):
        if value:
            result[key] = value
    if has_design_profile:
        result["designProfile"] = design_profile
    return result


def _run_git(arguments, timeout=300_000):
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        completed = subprocess.run(
            ["git", *arguments], capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout / 1000, env=env, creationflags=creation_flags,
        )
    except FileNotFoundError:
        raise RuntimeError("未找到 git 命令，请先安装 Git 并加入 PATH")
    except subprocess.TimeoutExpired:
        raise RuntimeError("Git 操作失败")
    if completed.returncode != 0:
        detail = " ".join([line for line in (completed.stderr or completed.stdout or "").strip().splitlines() if line][-4:])
        raise RuntimeError(detail or "Git 操作失败")
    return completed.stdout or ""


def sync_code_repository(repository, cache_path=None):
    if repository.get("sourceType") != "remote":
        root = str(pathlib.Path(repository.get("path") or "").resolve())
        if not pathlib.Path(root).is_dir():
            raise ValueError("代码库路径不是目录")
        requested = str(repository.get("branch") or "").strip()
        current = ""
        try:
            current = _run_git(["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], 15_000).strip()
            if current == "HEAD":
                current = ""
        except Exception:
            pass
        if current and requested and requested != current and cache_path:
            target = pathlib.Path(cache_path).resolve()
            shutil.rmtree(target, ignore_errors=True)
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                _run_git(["clone", "--depth", "1", "--single-branch", "--branch", requested, root, str(target)], 180_000)
            except Exception as error:
                shutil.rmtree(target, ignore_errors=True)
                raise RuntimeError(f"本地代码库分支读取失败：{error}")
            return {"path": str(target), "branch": requested}
        return {"path": root, "branch": current or requested}
    target = pathlib.Path(repository.get("path") or "").resolve()
    shutil.rmtree(target, ignore_errors=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    arguments = ["clone", "--depth", "1", "--single-branch"]
    requested = str(repository.get("branch") or "").strip()
    if requested:
        arguments.extend(["--branch", requested])
    arguments.extend([str(repository.get("remoteUrl") or ""), str(target)])
    try:
        _run_git(arguments, 300_000)
    except Exception as error:
        shutil.rmtree(target, ignore_errors=True)
        raise RuntimeError(f"在线代码库拉取失败：{error}")
    branch = requested
    if not branch:
        try:
            branch = _run_git(["-C", str(target), "rev-parse", "--abbrev-ref", "HEAD"], 15_000).strip()
        except Exception:
            branch = ""
    return {"path": str(target), "branch": branch}


def list_repository_branches(source_type, source_value):
    source = str(source_value or "").strip()
    if not source:
        raise ValueError("请先填写代码库地址或本地路径")
    try:
        if source_type == "remote":
            output = _run_git(["ls-remote", "--heads", source], 60_000)
        else:
            output = _run_git(["-C", str(pathlib.Path(source).resolve()), "for-each-ref", "--format=%(refname:short)", "refs/heads"], 30_000)
    except Exception as error:
        if source_type == "local":
            return []
        raise RuntimeError(f"读取分支失败：{error}")
    branches = []
    for line in re.split(r"\r?\n", output):
        value = (line.split("\t")[1] if "\t" in line else "") if source_type == "remote" else line.strip()
        value = re.sub(r"^refs/heads/", "", value).strip()
        if value:
            branches.append(value)
    rank = lambda value: 0 if value == "master" else 1 if value == "main" else 2
    branches.sort(key=lambda value: (rank(value), value.lower()))
    return _unique(branches, 100)


def repository_memory_parts(repository, unit_name):
    index = repository.get("index")
    if not index:
        return []
    unique = lambda values, limit: _unique(values, limit)
    parts = [
        {"key": "source", "label": "代码库来源", "value": f"{repository.get('name', '')} · {repository.get('remoteUrl') if repository.get('sourceType') == 'remote' else repository.get('path')}"},
        {"key": "branch", "label": "模块、业务单元与分支", "value": " · ".join(item for item in [
            f"模块：{repository.get('module')}" if repository.get("module") else "",
            f"{unit_name} · {repository.get('branch') or '默认分支'}",
        ] if item)},
        {"key": "design", "label": "核心设计", "value": "；".join(unique([
            *(index.get("architecture") or []), *(index.get("stack") or []),
            f"框架：{index.get('framework')}" if index.get("framework") else "",
            f"UI 库：{index.get('uiLibrary')}" if index.get("uiLibrary") else "",
        ], 20))},
        {"key": "constraints", "label": "前端约束", "value": "；".join(unique(index.get("frontendConstraints") or [], 20))},
        {"key": "flows", "label": "核心流程", "value": "；".join(unique(index.get("coreFlows") or [], 20))},
        {"key": "links", "label": "路由 / 组件 / 接口 / 数据模型", "value": "；".join(item for item in [
            f"路由：{'、'.join(unique(index.get('routes') or [], 30))}" if index.get("routes") else "",
            f"组件：{'、'.join(unique(index.get('components') or [], 30))}" if index.get("components") else "",
            f"接口：{'、'.join(unique(index.get('apis') or [], 30))}" if index.get("apis") else "",
            f"数据模型：{'、'.join(unique(index.get('tables') or [], 30))}" if index.get("tables") else "",
        ] if item)},
    ]
    return [part for part in parts if part["value"]]


def diff_repository_memory(before, after):
    old = {part.get("key"): part for part in before}
    changes = []
    for part in after:
        previous = old.get(part.get("key"))
        if not previous or previous.get("value") != part.get("value"):
            changes.append({"label": part.get("label", ""), "before": previous.get("value", "") if previous else "", "after": part.get("value", "")})
    return changes
