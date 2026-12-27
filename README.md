# AI 工作台

[![Latest release](https://img.shields.io/github/v/release/wkmit/ai-workbench?display_name=tag&color=ff7a2f)](https://github.com/wkmit/ai-workbench/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Windows x64](https://img.shields.io/badge/Windows-x64-2563eb)](https://github.com/wkmit/ai-workbench/releases/latest)
[![macOS](https://img.shields.io/badge/macOS-arm64%20%7C%20x64-111827)](https://github.com/wkmit/ai-workbench/releases/latest)

本地优先的 **AI 项目交付工作台**。它把需求、设计、原型、项目文档和交付确认收进同一个按项目与版本管理的本地工作空间，让个人和小团队借助 AI 推进项目，同时保留人的判断、审查与确认。

当前版本 **0.12.0**：Electron + React 界面、Python sidecar、四套可切换主题、GitHub Releases 自动更新与 Windows / macOS 安装包。

## 产品定位

AI 工作台定位为 **本地优先的 AI 项目交付控制台**，不是通用聊天客户端，也不是只做代码补全的编辑器。

它围绕「项目 → 版本 → 交付」组织工作：

- **项目现场**：一个本地工作空间管理多个项目、版本、需求、文档、原型、代码库与历史记录。
- **五步交付链路**：需求澄清 → 设计确认（BRP / PRD）→ 交互原型 → 版本产物（项目文档、操作手册等）→ 交付确认；每一步都能看到当前状态与下一步。
- **AI 是协作者，不是替代决策的人**：AI 结合当前项目与版本上下文，协助梳理需求、分析风险、生成与检查交付内容；关键结果需要用户确认，高风险动作保留人工审查与确认边界。
- **本地优先、模型可配置**：项目数据与工作空间保存在本机，不需要先部署云端服务；可以接入自选的大模型 API 或本地模型。调用云端模型时，相关上下文会发送到你配置的模型服务商。
- **可追溯与可复用**：需求、PRD、原型、文档、操作手册与交付确认围绕同一个版本对齐，降低在多份文档、多个工具间来回切换的成本。

一句话：**把 AI 放进真实的产品交付流程里，让一个人或小团队也能看清全局、推进下一步，并把事情稳定交付。**

## 适用人群

**主要适合：**

- **产品经理 / 产品负责人**：从需求澄清、BRP / PRD 到原型与项目文档，希望在同一个工作空间推进交付，并让 AI 协助整理、生成与查漏的从业者。
- **独立开发者 / 一人公司 / 小型产品团队**：需要一个人承担产品、设计、开发、测试与交付等多个角色，希望用 AI 补齐流程和文档能力，但仍要自己掌控关键决策。
- **项目经理 / 交付顾问 / 售前解决方案人员**：需要按项目与版本梳理范围、风险、交付物与确认项，并为业务用户准备操作手册、减少口头同步成本的人。
- **重视本地数据与可控 AI 的实践者**：希望项目资料保存在自己的设备上，能够自选模型服务，并且不把关键写入完全交给自动化的人。

**不太适合：**

- 只需要通用聊天、写作或代码补全工具的用户。
- 期望 AI 全自动完成需求决策、擅自修改内容或无人审查直接上线的大型流程。
- 当前版本是单人本地桌面应用，不是多人实时协作的 SaaS；需要企业级多租户、复杂审批矩阵的组织应评估后再使用。

## 界面预览

![浅色 Daylight 总览界面](docs/screenshots/overview-light.png)

| 信号台 · 深色总览 | 浅色 Daylight · 看板 |
| --- | --- |
| ![信号台深色总览](docs/screenshots/overview-dark.png) | ![浅色看板](docs/screenshots/board-light.png) |
| **命令面板（Ctrl K）** | **控制台新人指引** |
| ![浅色命令面板](docs/screenshots/command-palette.png) | ![控制台新人指引](docs/screenshots/onboarding.png) |

> 截图使用演示工作区的测试数据；工作区本地路径已做模糊处理。

## 参与贡献

本项目公开接受 Issue 与 Pull Request。出于发布与升级链路的安全，`main` 分支仅允许仓库所有者 `@wkmit` 直接推送；其他贡献者请 Fork 后在独立分支开发，并提交 Pull Request，至少获得 1 个批准且解决全部审查对话后才能合并。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 下载与安装

Windows、macOS 安装包统一发布在 [GitHub Releases](https://github.com/wkmit/ai-workbench/releases/latest)。

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| Windows x64 | `AI-Workbench-<版本>-win-x64.exe` | NSIS 安装向导，可选择安装目录；通过 `latest.yml` / blockmap 增量更新 |
| macOS Apple Silicon | `AI-Workbench-<版本>-mac-arm64.dmg` | 适用于 M1 / M2 / M3 / M4 等 Apple Silicon；同目录提供 `.zip` 更新包与 `arm64-mac.yml` |
| macOS Intel | `AI-Workbench-<版本>-mac-x64.dmg` | 适用于 Intel Mac；同目录提供 `.zip` 更新包与 `x64-mac.yml` |

> 当前公开构建未配置 Windows 代码签名证书或 Apple Developer ID / 公证凭据，因此首次打开可能出现系统安全提示；macOS 未签名构建需要右键「打开」，自动安装更新在 macOS 上需要有效签名，Windows 打包版的自动更新链路已完整支持。

### 自动更新与发布

打包版在 **设置 → 工作空间 → 自动更新** 中检查并安装更新：

1. 点击「检查更新」，从本仓库最新 GitHub Release 读取版本清单。
2. 发现更高版本后点击「下载更新」，界面显示下载进度。
3. 下载完成后点击「重启并安装」，应用退出、覆盖安装并自动重新启动。
4. 也可以绕过应用内更新，直接在 [Releases](https://github.com/wkmit/ai-workbench/releases/latest) 下载安装包。

实现方式：`electron-updater` 的 GitHub provider；Windows 使用 NSIS + `latest.yml` / `.blockmap`，macOS 使用 ZIP + DMG，并为 Apple Silicon / Intel 分别写入 `arm64-mac.yml` / `x64-mac.yml` 更新通道。环境变量 `WORKBENCH_UPDATE_URL` 仍可覆盖为自建 generic 更新源。

发布新版本：

```bash
# 同步修改根目录和 apps/desktop 的 package.json version，例如 0.12.1
git tag v0.12.1
git push origin main --tags
```

推送 `v*` 标签会触发 [Build desktop installers](.github/workflows/release.yml)：在 Windows、macOS（Intel 与 Apple Silicon）原生 runner 上分别构建 PyInstaller sidecar 和 Electron 安装包，最后由单个发布作业同时创建 Release 并上传全部资产。`workflow_dispatch` 只用于手动验证构建，不会发布 Release。详细步骤见 [docs/RELEASING.md](docs/RELEASING.md)。

## 工作台个性化与手册归属

- **设置 → 个性化**：支持界面语言（简体中文、English Preview，以及自定义 JSON 语言包）、内置前端模板（信号台 / 浅色 Daylight / 编辑台 / 蓝图）、强调色、信息密度、标题字体、自定义 CSS，并可将当前样式保存为可复用的自定义模板。配置保存在本机 `localStorage`（`ai-workbench.personalization.v1`），不写入项目数据库；自定义 CSS 只作为样式注入，不执行 JavaScript。
- **多语言范围**：内置 English Preview 覆盖工作台外壳、侧栏、总览、命令面板、控制台新人指引、项目操作手册入口与个性化设置页；旧业务页面保留中文原文，自定义语言包可用「中文原文 → 译文」词条逐步覆盖新增界面文字。
- **项目操作手册**：归属「项目资产 → 操作手册」，是当前项目按版本生成的交付产出物，面向业务用户（最终使用者）；生成文案采用业务操作口径，不再是工具与系统配置。工作台自身说明位于「工具与系统 → 使用说明」。
- **导航归属**：需求也是项目资产，归入「项目资产 → 需求」；工作台分组保留总览、总控、看板、交付中心。
- **控制台新人指引**：首次打开某个工作空间后自动显示 5 步引导（定位、总览与命令面板、交付链路、项目手册归属、个性化）；可跳过或完成后按工作空间记住状态，可在「工作台使用说明」中点击「再次查看控制台新人指引」重播。

## 开发

```bash
pnpm install
pnpm dev
```

检查与测试：

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm --filter @ai-workbench/desktop dist:win
pnpm --filter @ai-workbench/desktop dist:mac
```

> 在 DSH shell 中 `ELECTRON_RUN_AS_NODE=1` 可能被继承。`apps/desktop/scripts/dev.mjs` 会在启动 Electron 前移除它；构建后的应用不受影响。

## Electron + Python sidecar

- Electron/React UI 保留；Electron main 通过 stdio JSON Lines 按需拉起 Python sidecar。开发模式加载 `apps/desktop/python_backend/sidecar.py` 和 venv；安装包加载 `resources/python_backend/ai-workbench-sidecar.exe`，不依赖用户安装 Python。
- 业务主路径已迁 Python（Agent、交付、工作流、代码库、MCP、密码箱、记忆与知识库等），详细范围与 Electron 宿主渲染边界见 `apps/desktop/python_backend/MIGRATION.md`。
- 语义检索依赖 `chromadb==1.5.9`、`fastembed==0.10.0` 与 BGE-small-zh-v1.5（ONNX 512 维）。知识库与记忆层使用 Chroma 持久化集合（工作区 `.workbench/cache/chroma`）；依赖/模型不可用时回退 SQLite FTS5 + 哈希向量。
- 开发准备：`cd apps/desktop/python_backend && py -m venv .venv && .venv\\Scripts\\python.exe -m pip install -r requirements.txt`。模型缓存于 `python_backend/models/`；网络受限可先设置 `HF_ENDPOINT=https://hf-mirror.com`。可用 `WORKBENCH_PYTHON` 覆盖解释器。
- 打包（Windows）：先安装构建依赖 `.venv\\Scripts\\python.exe -m pip install -r requirements-build.txt`，再运行 `pnpm --filter @ai-workbench/desktop dist:win`。流程会先用 PyInstaller 生成独立 sidecar（带 Chroma/FastEmbed/模型），再用 electron-builder 生成 NSIS 安装包。
  - 安装包位于 `apps/desktop/release/AI-Workbench-<版本>-win-x64.exe`，免安装验证目录位于 `apps/desktop/release/win-unpacked/`。
  - 首次语义检索会把随包模型复制到 `%LOCALAPPDATA%\\AI-Workbench\\models`（可用 `WORKBENCH_MODEL_DIR` 覆盖），使安装目录只读时也能运行。
- 打包（macOS）：在对应架构的 Mac 上安装 `requirements-build.txt`，再运行 `pnpm --filter @ai-workbench/desktop dist:mac`；跨平台发布以 GitHub Actions 为准，两个架构分别使用原生 PyInstaller sidecar。

### 可配置向量记忆后端

入口：**AI 记忆 → 设定记忆 → 向量记忆后端**（[MemoryBackendSettings.tsx](apps/desktop/src/renderer/src/MemoryBackendSettings.tsx)）。配置按工作区保存在 SQLite `settings.ai_memory_backend_settings`，API Key 经 Electron `safeStorage` 加密后单独保存在 `settings.ai_memory_backend_secrets`；普通配置接口只返回脱敏结果，Python 仅在运行时通过 host `vault:decrypt` 事件解密。也可用环境变量作为密钥兜底（`apiKeyEnv`）。

- Embedding：本地 `fastembed`（默认 BGE-small-zh-v1.5，512 维，离线缓存，可配 `threads` 推理线程数）或 `openai-compatible` HTTP `/embeddings`（模型、endpoint、维度 `auto|N`、L2 normalize、batchSize、threads、timeout、maxInputChars、自定义请求头 JSON）。
- 向量库：`chroma-local`（工作区 `.workbench/cache/chroma`，内嵌、无需服务）或 `chroma-http`（外部 Chroma 服务 root URL、tenant、database、Bearer API Key、自定义请求头 JSON）。
- 自定义请求头可在 UI 中按 JSON 对象编辑；值支持 `{apiKey}` 占位符，在运行时替换为 safeStorage 解密后的密钥。设置占位符后不再自动追加 `Authorization: Bearer`，便于适配 `api-key`、`x-api-key` 等非标准认证头。请求头配置只保存占位符，不保存密钥明文。
- 索引：`cosine | l2 | ip`，HNSW `m / efConstruction / efSearch`；Chroma 构造时使用 typed `configuration.hnsw`。
- 召回：知识库 `topK / candidateK / minScore`，记忆分层 `project / version / session topK`。IPC 的 `knowledge:search` 与 Agent 预检索不再传死 limit，读取配置 topK。
- 指纹与隔离：embedding provider/model/dimension/normalize + metric + HNSW 生成 SHA-256 指纹；默认配置沿用 `workbench_knowledge/workbench_memory`，任何非默认身份使用 `..._v2_<fingerprint12>`。更换模型/维度/索引不会向旧集合混写，首次检索时从 SQLite 自动重建到新集合；回退旧配置可复用旧集合。
- 失败策略：`fallback.policy=hash` 允许 SQLite FTS5/哈希降级；`policy=off` 或 `strict=true` 直接返回错误，`memory_backend_status` 返回 `fallback/error/fingerprint/collections/...`。`health` 保留快速静态信息，真实后端以 `memory_backend_status` 为准。
- Bridge：`knowledge.getBackendConfig()` / `saveBackendConfig(config)` / `backendStatus()`；对应 Python RPC `memory_backend_get/save/status`。检索类 RPC 在 Python worker 线程执行，避免等待 Electron `safeStorage` 回复时阻塞 stdin 循环。
- 配置说明：向量记忆后端面板内置可折叠“配置说明与推荐”，并在维度输入下动态提示：本地 BGE 默认 512 维，外部 `auto` 采用模型原生维度；只允许模型明确支持时降维。维度增大可能改善细粒度区分，但存储/内存/传输/索引成本近似线性增加且不保证更准；维度减小更省资源、更快但可能丢失语义细节和召回。面板同时给出本地/外部 Embedding 与 Chroma 的适用场景、cosine/l2/ip 与归一化、HNSW M/efConstruction/efSearch、topK/candidateK/minScore、记忆分层额度与降级策略的权衡和推荐起步组合。
- 维度可调边界：FastEmbed 本地模型的输出维度由模型结构固定，BGE-small-zh-v1.5 原生 512 维，不能任意改为 128/256/384；128/256/384/512/1024/2048 等只是常见值，OpenAI-compatible 服务只有在模型支持 `dimensions` 参数时才可降维，否则配置 `auto`。低配电脑优先降低 `batchSize`/`threads`/`topK`/`maxInputChars` 或改用外部 API；仅降低输出维度不会减少本地模型的计算图。
- 设置页加载：打开向量记忆后端时先只读取 SQLite 配置并立即显示可编辑表单，不再等 FastEmbed/Chroma 初始化；运行状态需点击“检测后端状态”或在保存配置后后台检测。首次检测/检索需要加载本地 ONNX 模型（打包首启还含约 90.8 MB 模型复制），之后同一 sidecar 进程复用已初始化的后端。
- 当前边界：外部语义召回走向量 topK + `minScore`；SQLite 哈希 fallback 仍保留原有固定混合打分，尚未把 RRF/自定义 hybrid 权重做成 UI 配置。

## 当前已实现

- 工作台控制与安全加固（未变更版本号）：
  - P0 口径收窄：执行模式下 AI 发起的工作台内容删除（文档 / 需求 / 需求点）与非只读 MCP 工具调用进入沙箱；新建、修改、切换当前项目或版本不再进入沙箱；人工 UI 删除只做界面二次确认，不经过 AI 沙箱；
  - MCP 工具目录在每轮 `runAgent` 入口冻结：独立规范化函数排序 MCP 工具并递归排序 schema 键，`wireHash` 与 `catalogFormatVersion` 写入 `model_request_usage`；轮次内连接变化下一条消息才生效，断连/被拒记入本轮单调失效集合，返回结构化可重试错误（下一条消息可重试）并写失败审计；
  - 沙箱显式暂停/续跑：P0 后本轮停在 assistant `tool_calls` 边界，已执行的普通工具结果保存在暂停快照、不提前提交 transcript；确认或拒绝后补齐 tool 结果、整批提交并自动继续，无需用户再发“继续”；确认用条件更新原子抢占并记录 `turnId + step + toolCallId` 审计字段；跨暂停累计单轮步数预算；暂停期间新消息被拒绝并提示先确认或拒绝；MCP 连接增加主进程原生确认；IPC 入口增加发送方与高风险参数运行时校验；
  - 上下文体量：压缩前把旧 transcript gzip 归档到 `.workbench/sessions/<sessionId>/checkpoints/` 并登记 `transcript_archives`；增加 4 MB 字节上限兜底（可用 `WORKBENCH_TRANSCRIPT_MAX_BYTES` 调整），超限强制压缩或确定性裁剪；确认基线记录语义审查接受项、审查模型/时间、确认人与内容指纹并在导出元数据中展示；模板提示明确“生成与校验使用项目格式、导出使用内置版式”。
- 版本变更规则（0.11.2）：
  - BRP 与 PRD 格式基本一致：未单独上传 BRP 模板时，自动沿用当前项目已启用的 PRD 模板，并排除截图相关章节；BRP 为纯文字，不生成截图；
  - 模板章节自动分为「必需」与「可选」：背景、目标、范围、角色、场景、权限、流程、数据接口、非功能、依赖风险、追溯矩阵、截图附录等常见骨架章节为可选；功能/变更需求、规则与异常、验收为必需；
  - 可选的固定格式章节可以省略、留空或写“本期不涉及”，不再作为阻断；`parseModelPrd` 允许可选章节正文为空；
  - 默认强制检查从 BRP 10 章 / PRD 11 章收窄为 BRP / PRD 各 3 类核心（变更需求、规则与异常、验收），长度门槛同步降低；
  - 生成 Prompt 改为「当前版本变更说明」：只写本版本新增 / 修改 / 移除 / 直接影响边界，不重写全产品存量，不编造角色、场景、权限或非功能要求；
  - 本地结构化草稿同步减少无关骨架的 TODO：背景、范围、目标、角色场景权限、流程、数据接口、非功能、依赖风险等不再被强制填充。
- 交付审查与确认（0.11.1）：
  - 配置可用模型后，BRP、PRD 可点击「运行语义审查」；这是独立于生成的一次新模型调用，只返回结构化问题清单，不直接改写产物；
  - 审查问题含 `ruleId`、严重级别、章节、原文摘录、原因、最小修改建议；规则覆盖无来源事实、需求点遗漏、前后矛盾、规则 / 权限 / 异常路径缺失、验收不可测试、越界、跨产物不一致等；
  - 审查结果与内容摘要绑定：内容变化后旧审查自动显示过期；实际模型使用下，未运行 / 过期 / 含阻断项不能确认基线；
  - 提示项可在点击「确认基线」时明确接受并写入确认记录；后端要求当前确定性提示与语义提示均由调用方显式接受，不再直接带警告通过；
  - 演示 / 未配置模型时语义审查按钮禁用并说明原因，不会伪装模型审查。
- 个人版交付中心增强（0.11.0）：
  - 项目文档格式：在交付中心为当前项目分别导入实际 BRP / PRD 的 `.docx` 或 Markdown 模板；自动解析主章节、表格表头与术语，先成为待确认候选，再手动启用。启用后的章节契约用于模型提示与结构校验；候选 / 启用 / 归档均保留版本。
  - 模板自我优化：可点击「从当前产出学习优化」，对比当前项目启用模板与当前版本实际保存的产物章节；只有用户采用建议后才发布模板新版本，旧版本归档并可回退启用；只学习章节结构，不复制业务事实。
  - 自定义格式只作用于模型生成；演示 / 未配置模型仍使用内置本地结构化草稿。实际 Word 模板文件会保存在工作空间作为样式参考，但本版导出仍使用内置交付版式。
  - PRD 模型输出支持 `sourceRefs`、`requirementPointIds`、`openQuestions` 结构化字段并随 PRD 保存；新增确定性来源校验：无效 REQ / DOC 引用阻断，未匹配的 CODE / BRP 引用提示。
  - 原型定位为「交互初稿 · 视觉待确认」，版本原型元数据标记每个页面覆盖的需求点。
  - 原型「需求注释」配置：产品可在原型卡片开启 / 关闭，开启后重新生成版本原型得到带右侧只读注释抽屉的版本（页面目标、需求点、流程、规则、权限、异常、PRD 摘录、待确认项）；关闭后重新生成为纯原型。注释层不属于产品界面；PRD 自动截图始终先去注释层，不混入截图。
- 版本交付中心（0.10.0）：
  - 左侧「工作台 → 交付中心」进入；按当前项目 / 业务单元 / 版本装配上下文，展示版本目标、需求、需求点、已确认设计、关联文档、已索引代码库、BRP、版本原型等来源状态；
  - 三类产物契约：BRP 是版本需求整体业务描述；原型是版本需求整体可交互前端；PRD 承接 BRP 与当前版本原型，并为界面需求挂载页面截图；
  - 标准生成与预检：BRP / PRD 强约束 Skill 含输入边界、固定章节、禁止编造、禁止内部交付 BRP 混入市场分析、需求与需求点覆盖、来源回链等约束；模型输出只有通过章节结构、需求覆盖、长度和正文边界预检才写入草稿；
  - 演示或未配置模型时明确标为「本地结构化草稿 · 未调用模型」；使用真实模型时记录用量，模型输出不合规时拒绝写入并提示缺失项；
  - 生成顺序受约束：PRD 必须已有当前版本 BRP；版本原型按当前版本需求与设计聚合生成页面，并建立页面与需求的覆盖标记；
  - PRD 自动抓取当前版本原型的页面截图，按原型页面模型映射到对应需求；缺截图或仍有 TODO 等会显示阻断 / 提示，不伪造无界面需求的页面，缺依据统一标 `[TODO: 待确认：...]`；
  - 人工确认基线：三类产物可在无阻断项时确认基线并记录确认时间；内容变化后旧确认自动显示「基线已变更」，需重新确认；
  - 在线 Markdown 阅读：PRD / BRP 详情页提供目录、层级缩进、当前章节高亮、平滑跳转、稳定锚点与窄屏静态目录；
  - 导出：BRP / PRD 可从交付中心或详情页导出 Word（.docx，带交付版式、封面、标题样式、目录域、页眉页脚、表格与截图）、PDF（A4、中文、封面、目录、分页与截图附录）与 Markdown（带目录）；版本原型可导出离线可交互 HTML；已确认基线与草稿导出有明确状态标识。
- Electron + React + TypeScript + Vite 工程骨架；
- 工作空间选择页：
  - 最近工作空间
  - 打开已有目录
  - 新建工作空间
  - 遇到非工作空间目录时提示初始化；
- 本地工作空间：
  - `.workbench/workspace.json`
  - `.workbench/workbench.db`
  - `files/`、`skills/`、`workflows/`、`backups/`、`exports/`
  - 禁止 OneDrive / iCloud / Dropbox / Google Drive / 网络盘路径；
- SQLite 数据存储：
  - 新建工作空间不自动生成演示项目，初始为空项目状态
  - 用户在「项目」页手动新建项目
  - 新建项目自动生成主业务单元与初始版本 v0.1
  - 项目、需求、看板、流程、文档、PRD、会话与消息
- Electron IPC：工作空间、主数据、会话、模型配置、沙箱；
- 总控：
  - 会话列表 / 会话 / 产出
  - 响应式工作台：仅宽屏且足够高时使用铺满视口的三栏布局；窗口拖窄或拉矮后切换为自然页面滚动的两栏（会话列表 + 会话，产出在下方），更窄时单栏堆叠；各面板获得可用的固定高度，避免标题、消息与输入区被压扁重叠；会话列表加宽到 224px，窄栏下会话头部工具自动换行，输入区元信息自动换行；
  - 执行 / 计划 / 问答三模式
  - LangGraph StateGraph
  - FlowRAG Phase 0 最小显式路径检索
  - 总控上下文可选项目 / 版本 / 需求，未选择时回退当前项目，选择后按版本、需求逐级为主
  - 执行模式常规写入直接执行，仅 P0 级操作进入沙箱确认
  - 演示 Provider；
- 模型配置：
  - 同时配置多个独立模型配置：内置演示模式、DeepSeek、OpenAI、Anthropic Claude、Google Gemini、阿里通义千问、月之暗面 Kimi、智谱 GLM、字节豆包、腾讯混元、百度文心、MiniMax、xAI Grok、Mistral、Groq、硅基流动、OpenRouter、Ollama 与自定义 OpenAI-compatible 提供商预设；每个模型独立设置 API 地址、模型 ID、价格、上下文窗口、工具调用上限及 API Key；旧版单模型/多模型版本配置自动迁移为可选模型配置
  - 模型配置以紧凑列表展示（名称 / 提供商 / 模型 ID / 状态 / 默认标记），点击列表项展开编辑；支持新增、删除、设为默认、检测连接、从接口获取模型列表；提供商与发现模型使用主题化下拉列表；总控输入框与顶栏显示并切换当前模型；API Key 输入框由外层容器提供唯一边框与聚焦光圈
  - 未配置 SK 时提示并跳转设置
  - 每个模型的 API Key 使用 `safeStorage` 独立加密保存到工作空间，互不混用；
- 看板、总控、设置页面；
- Phase 1 工作空间页面：
  - 项目：项目列表、新建/编辑/删除项目、切换当前项目、业务单元新增/编辑/删除、版本新增/编辑/删除、切换当前版本；
  - 项目页布局：当前项目概要始终置顶，全部项目列表移入顶部「项目列表」按钮打开的独立弹窗，弹窗内支持搜索、滚动、当前标记、切换项目与按项目删除（删除入口不在当前项目页底部）；业务单元可点击选择，右侧项目版本按所选业务单元联动展示；业务单元与项目版本两块面板固定同高（桌面 452px），默认各展示 2 张卡片（业务单元与版本卡片格式一致），其余分别进入「更多」弹窗，弹窗内可完成选择业务单元、查看/设为当前/拆分/编辑/删除版本等完整操作；窄屏自动换行；
  - 项目内容：业务单元/版本下方新增「项目内容概览」统计卡（需求、需求点、当前版本需求、文档、PRD、会话消息、技能、工作流、MCP、流程卡片）和「最近更新」列表（汇总文档、总控会话、技能、工作流的最新更新时间）；
  - 需求：搜索筛选、需求新建/编辑/删除、需求点新增/编辑/删除、关联/取消关联文档、版本/优先级/完善/交付/设计状态；
  - 需求设计：逻辑变更、影响范围、关键流程图、AI 重新分析、手动调整与确认设计；
  - 需求原型：根据需求点、需求设计与关键流程自动生成 PC / 移动端交互原型，支持预览、重新生成与导出 HTML；
  - 原型菜单：按项目与版本筛选全部原型，支持预览、导出 HTML 和通用原型 JSON（包含可导入墨刀的 HTML 清单）；
  - 项目文档：多级目录、新建/重命名/删除文件夹、文档新建/编辑/删除、移动目录、启用/停用、搜索、点击后按需打开预览弹窗、支持 Markdown/文本/图片/PDF/Word 等格式、原文件下载与全部导出、本地文档导入；
  - PRD 工坊：版本列表支持按业务单元筛选（默认当前版本所属业务单元，含「全部业务单元」选项）；版本行显示归属业务单元、发布状态与 PRD 状态；切换业务单元只展示该单元名下版本，进入详情页标题也带业务单元信息；缺失版本可生成 PRD 草稿；
  - 使用说明：目录为手风琴层级（只展开一个一级章节，点击切换时其他章节自动收起；无子级目录直接定位），桌面宽屏下页面锁在一屏内，左侧目录与右侧正文各自内部滚动，点击目录只平滑滚动右侧正文、不带动整个页面；窄屏下目录有最大高度且独立滚动；
  - 需求页与原型页：页面筛选、需求新建/编辑表单、需求点状态、记录类型、文档关联、原型项目/版本筛选全部改用主题化 `DropdownSelect`，不再出现系统蓝色原生下拉框；筛选下拉支持键盘操作、选中状态、计数/当前版本等辅助标签；
- 新增本地数据表：
  - `business_units`、`versions`、`requirement_points`、`documents`、`prd_documents`；
- AI 能力基础模块：
  - 每个项目自动初始化内置 SKILL：
    - 需求澄清与拆解
    - PRD 撰写与评审
    - 原型设计与走查
    - 总控：项目与版本操作
    - 总控：需求与需求点操作
    - 总控：PRD 与项目文档操作
  - 每个项目自动初始化内置 MCP 配置：
    - 工作台数据库（SQLite / DBHub）
    - 工作台文件系统
    - 产品原型与网页走查（Playwright）
    - 项目记忆（Memory）
    - 产品调研搜索（Brave，默认停用，需配置搜索密钥）
  - 技能、工作流、MCP、知识库基础管理；
- P0 AI 运行时：
  - DeepSeek / OpenAI-compatible / Ollama 模型接入与模型列表/连接测试；
  - 模型提供商自动带入接入地址与默认模型列表，支持自定义 OpenAI-compatible 接入；
  - 可在设置中同时配置多个不同提供商/不同模型，总控会话输入框可直接切换，下一次请求即使用对应提供商、地址、密钥与参数；
  - 流式输出、取消生成、超时与无输出重试；
  - 总控工具调用：项目、业务单元、版本、需求、需求点、文档、PRD、文件夹；
  - 计划模式硬禁止写入；执行模式常规写入直接执行；仅工作台内容删除（文档 / 需求 / 需求点）与非只读 MCP 工具等 P0 级操作进入沙箱，确认或拒绝后自动续跑；人工 UI 删除走界面二次确认，不经过 AI 沙箱；
  - 会话历史、跨会话项目上下文、启用 SKILL 注入；
  - 工作流按步骤执行、失败重试与运行记录；
  - MCP stdio 实际连接、工具发现/调用、工具白名单、环境变量与审计；
  - 知识库本地分块、384 维哈希 Embedding、检索与引用；
  - AI 记忆：设定记忆（人工维护）+ 项目记忆 / 版本记忆 / 会话记忆（工作台自动生成与切换）；
  - 代码库配置与索引：同一项目、同一业务单元支持关联多个代码库（前端、后端、App 端或不同模块）；每个代码库可填写模块 / 用途、关联一个或多个业务单元（不选即全项目通用），支持按业务单元筛选、单个或批量「加载记忆」、编辑配置与启停；自动提取框架、模块、路由、接口、数据模型与组件，生成项目概要、功能流程、主线结构与数据交互链路，项目记忆、版本记忆与代码理解文档汇总全部启用代码库；
  - 已有功能与原逻辑：代码库索引与既有需求设计汇总为项目记忆项「已有功能与原逻辑」；需求拆解、设计分析、BRP、PRD 与总控上下文统一引用，新增只读工具 `workbench_get_existing_functionality`，分析结果明确「复用 / 改造 / 新增」；
  - 前端设计基线与原型自迭代：索引前端代码库时提取主色、辅助色、背景、表面、文字、边框、侧边栏、字体、圆角与布局特征；生成原型时匹配相似已有功能并展示「已有功能对照」，按代码库设计基线执行「生成 → 自检 → 修正 → 复核」迭代，需求原型页签展示参考代码库、自检得分、迭代轮数、优化点与已有功能对照；
  - 项目记忆与内置技能自我迭代：根据代码库索引、需求与已确认设计自动生成「项目学习记忆」，并仅优化内置技能的「项目自学习补充」层（原有内置指令保留，历史版本自动记录、只读）；自定义技能不被自动修改；证据未变化时不重复写入版本，人工设定与已确认基线优先；AI 记忆页可查看迭代状态与已优化内置技能版本并「立即自我迭代」；
  - 技能治理：内置技能不可手动编辑、删除或回滚，仅可切换启用状态，内容只通过自我迭代优化；自定义 Skill 支持新建、上传（JSON 模板 / Markdown / TXT，上传后默认启用）、编辑、启停、历史版本回滚与删除；
  - 跨版本风险检测：对比未上线版本的需求与设计，生成需求预警、风险项与风险报告；版本支持设置发布状态；
  - 需求点拆分：项目页可将版本下的需求点移动到其他版本、新建版本或未排期；拆分是移动而非复制，需求自身版本不变，需求点保留拆分历史，项目页展示拆分记录；
  - 总控批量需求录入：同一段输入包含多个独立需求时，自动按需求号（如 REQ-101、SRS-7.2、需求号：1）或语义拆分成多条需求；用户明确给出的需求号保存在 `requirementNo` 并优先显示，未提供时沿用自动生成的内部需求号；每个需求同时按描述拆出可独立验证的需求点一并写入，多个需求号误用单条创建工具时服务端拒绝并引导改用 `workbench_create_requirements_batch`；
  - 需求号在需求列表、需求详情、看板、总控上下文选择框与产出概要中优先显示用户提供的需求号，内部分析、引用和关联仍使用原始稳定主键；
  - 版本发布状态统一为「未上线 / 开发中 / 已上线」，历史版本状态自动归一化；跨版本风险只对比未上线版本；
  - 需求问答自动归档：总控问答模式下系统筛选有价值的回答写入需求问答；需求页只展示归档列表，点击后在弹窗中查看完整回答；
  - 版本级原型：原型按版本聚合全部需求的设计范围，每个需求可查看同一份版本原型；总控选中需求生成原型时只在已有版本原型上增量新增当前需求页面；
  - DSH 风格上下文压缩：按模型上下文窗口估算 token 压力，自动把较早会话历史压缩为持久化检查点摘要并保留近期消息；摘要请求沿用原对话的 system、工具声明与待压缩前缀，只在尾部追加压缩指令；支持上下文溢出自检重试、超大工具结果修剪、可配置单轮工具调用上限；
  - 总控状态栏：显示会话轮次/步数、tok/s、累计用量、缓存命中率和上下文占用比例；状态栏下方可展开请求级缓存日志，逐次列出对话与摘要调用的输入、命中、未缓存、缓存写入、费用、耗时、步骤、模式及压缩标记；
  - 总控进入定位最新消息：切换回总控或切换会话时自动滚动到底部，并在 Markdown/流式输出的下一帧与布局稳定后再次校正滚动位置；
  - 统一默认上下文：总控顶部使用统一下拉选择项目，以及单个「业务单元 - 版本号」组合选择框（每个版本选项显示为“业务单元名 - 版本号”，默认当前版本，仍可切换项目范围）；需求列表默认筛选当前版本及所属业务单元（无则回退第一个业务单元）并优先展示该版本需求；原型页默认当前项目与当前版本；
  - 总控上下文下拉样式：自定义主题化下拉菜单（触发器状态、悬停/聚焦描边、选中勾选、当前标签、键盘方向键/Home/End/Enter/Esc 导航、点击外部关闭），替代系统默认蓝色高亮弹层；
  - 追加式模型 Transcript（缓存友好前缀）：每轮持久化实际发送的 assistant 工具调用、tool 结果与最终回答；下一轮沿用上一轮完整消息序列作为前缀，只追加新内容，不再从界面消息重拼历史；
  - 稳定前缀与动态运行时上下文：会话使用固定 system 头；工具清单顺序稳定且不随模式切换改变（MCP 连接集合变化仍可能改变工具清单）；模式、SKILL、设定/项目/版本/需求/会话记忆等动态层以 `transcriptLayer` 快照形式只在内容变化时追加到尾部，旧快照不被改写，新快照声明取代同层旧值；模式切换不改变工具清单，写入仍由服务端按模式硬拦截；压缩后自动重新注入当前运行时层；
  - 缓存增量减负：模型可见的会话层只保留稳定的任务锚点，不再重复追加历史里已有的“最近用户输入 / 最近回复结论”；知识库查询快照去重并限制为最多 3 条、每条 400 字、总计 1500 字；
  - 超大工具输出落盘：append-only 会话中超过 6000 字符的工具结果完整保存到 `.workbench/cache/tool-outputs/<outputId>.txt`，上下文仅保留 800 字头摘要 + 280 字尾摘要与 `outputId`，新增只读工具 `workbench_read_tool_output` 支持按 `start / maxChars` 分页回读原文；已发送的旧截断占位符保持原样不改写；
  - 模型 token 用量与费用估算：区分服务商缓存上报与未上报，命中率只统计有上报的样本；费用按未命中输入、缓存命中输入、缓存写入、输出分项计价，可在模型设置中配置缓存命中/写入单价；压缩摘要用量单列请求日志并计入回合汇总；
- P1 工作台产品能力：
  - 看板聚合项目重点待办与风险提示：自动识别待完善/待确认需求、缺失 PRD、待确认 P0 操作、跨版本风险、需求点缺失与设计未确认提示，并支持点击进入对应需求或页面；
  - PRD 章节编辑、历史版本、版本对比、回滚、模板生成与线上页面截图，自动同步到项目文档；
  - BRP 版本级纯文字业务需求描述，自动同步到项目文档；
  - 需求变更/澄清/完善记录、设计流程、设计说明、原型页面、原型草稿、原型自动同步到项目文档、工时与交付信息；
  - 知识库支持上传文件或从项目文档中选择知识来源，生成文件按业务单元 / 版本自动归类到项目文档；
  - 文档版本历史、差异对比、回滚、文件夹拖拽移动、图片/PDF 预览、Word 文本提取；
  - 全局搜索：项目、需求、文档、PRD、技能、工作流；
  - 技能与工作流历史版本和回滚；
  - 密码箱审计日志与密码轮换提醒；
  - 密码箱细粒度权限：查看密码、复制密码、自动填充分别授权，并支持域名白名单；
  - 本地安全填充服务：仅监听 127.0.0.1，临时令牌鉴权，Chrome/Edge 扩展可从工作台目录加载；
  - 应用图标、关于页、版本与环境信息展示；
  - 项目 JSON 导出/导入；
  - 工作空间 ZIP 备份/恢复（恢复时解压到新目录并打开）；
  - 技能与工作流模板 JSON 导入/导出；
  - 工作流手动触发、每天定时触发与运行记录；
  - 密码箱加密导出/导入；
  - electron-updater 基础检查与更新源环境变量配置；
  - 统一企业级弹窗表单、遮罩、ESC 关闭、页面滚动锁定与历史/版本对比弹窗；
  - 统一侧边栏、顶部栏、卡片、按钮、输入框、滚动条与焦点状态样式；
- 密码箱：
  - 项目环境新增/编辑/删除、当前环境；
  - 密码条目新增/编辑/删除、环境归属；
  - 页面布局优化：填充服务与表单间距更紧凑；环境/凭据左栏与右侧详情等高、左侧条目列表自适应填满面板；未选中条目时不再保留 500px 空白高度；页面级滚动区、MCP、代码库、使用说明正文/目录、看板内部滚动区均隐藏可见滚动条但保留滚轮/触控/键盘滚动能力；
  - 密码通过系统安全存储加密后写入 SQLite；
  - 列表不返回明文，显示/复制按需解密；
  - 复制账号、显示/隐藏密码、复制密码、随机密码生成；
  - 按环境分组、同环境同地址多条账号；
- 菜单：
  - 项目资料下的 BRP 已接入纯文字版本描述；项目操作手册已作为项目产出物归入「项目资产 → 操作手册」，工作台自身说明位于「工具与系统 → 使用说明」；
  - 知识库移动至 AI 能力分组。
- 本地数据库与 Agent 单元测试。
- electron-builder 配置：
  - Windows：NSIS 安装包，安装向导允许修改安装路径；
  - macOS：DMG / ZIP / PKG 目标配置；
- Windows 安装包可通过 `pnpm --filter @ai-workbench/desktop dist:win` 构建；安装包与构建产物不入库。

## 下一步

- 交付中心下一阶段：模板章节必需 / 可选手动编辑、Word 样式模板真实套用、模板从历史多次手改中学习措辞 / 表格列 / 校验规则、跨产物字段 / 状态 / 权限深度校验、原型状态清单与变更影响增量重生成、个人行业知识库；
- 自动更新发布源与真实更新流程、Windows 覆盖升级验证、代码签名与 macOS 实机构建/notarization。

## 目录

```text
apps/desktop/          Electron 桌面应用
  src/main/            Electron 主进程、IPC、数据库与 Python sidecar 桥接
  src/preload/         受控渲染层 API
  src/renderer/        React 界面与样式
  src/shared/          主进程与渲染层共享类型
  python_backend/      Python sidecar、Agent、检索、文档导出与业务领域服务
  resources/           浏览器扩展与静态资源
  build/               应用图标
  scripts/             开发与打包脚本
```

本仓库只包含可公开的源码与必要构建配置。`node_modules/`、`.venv/`、`release/`、`out/`、本地模型缓存、`.workbench/` 项目数据、个人工作空间、测试截图与内部参考文档均不入库。
