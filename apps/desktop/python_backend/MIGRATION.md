# Electron UI + Python sidecar 迁移台账（v1 P0–P3）

## Windows 打包（第 8 类）

- `python_backend/ai-workbench-sidecar.spec`：PyInstaller onedir 构建，收集 chromadb / fastembed /
  onnxruntime / tokenizers 等依赖，并带入 HTML 模板、内置技能、工具 schema 与 BGE 模型（`_internal/models`）。
- `requirements-build.txt` 固定 `pyinstaller==6.21.0`；`scripts/build-sidecar-win.mjs` 调用 venv Python 构建；
  `pnpm --filter @ai-workbench/desktop build:sidecar:win` 可单独重建，`dist:win` 会先建 sidecar 再打包 NSIS。
- `package.json` 的 `extraResources` 把 `python_backend/dist/ai-workbench-sidecar` 复制到安装包
  `resources/python_backend`；旧 Agent/MCP/LangGraph 依赖已移到 devDependencies，减小 app.asar。
- `pythonSidecar.ts` 开发时仍运行源码 + venv；打包时只发现并启动
  `resources/python_backend/ai-workbench-sidecar.exe`，参数 `--db <path>`，stdio JSON Lines 不变。
- 冻结 sidecar 的模型缓存：优先 `WORKBENCH_MODEL_DIR`；否则首次语义加载把随包模型复制到
  `%LOCALAPPDATA%\AI-Workbench\models`（写 `.model-cache-ready`），使只读安装目录不影响 FastEmbed；Chroma 仍写入工作区。
- 新增 `memory_backend_status` RPC / `knowledge:backendStatus` IPC，可区分真实语义后端与 fallback。
- 最终产物：
  - `release/win-unpacked/`（免安装验证）
  - `release/AI-Workbench-0.11.2-win-x64.exe`（NSIS 安装包，255,905,270 字节，含可配置记忆后端、自定义请求头、配置说明、懒加载状态与 threads 配置）
  - SHA-256：`94C5D5306BC6607C97DFA635C90330B4A9AFDA3A11EFD02B5044B1F9ADA6035F`
- 验证：
  - PyInstaller 冻结 sidecar 约 323.1 MB（含模型 90.8 MB），清理 PATH/PYTHONPATH/VIRTUAL_ENV 环境后直接用
    `WORKBENCH_MODEL_DIR` 独立目录运行：拷贝 90.8 MB 模型，`memory_backend_status` 返回
    `semantic-fastembed-chroma`、`BAAI/bge-small-zh-v1.5`、512 维、`chroma-hnsw-cosine`、`fallback=false`，
    13 条 memory 写入 Chroma 并返回 project top5。
  - 从 `win-unpacked/AI 工作台.exe` 启动（PATH 仅 System32/Windows、无 Python venv 环境变量、无 WORKBENCH_PYTHON），
    进程树确认子进程为 `resources/python_backend/ai-workbench-sidecar.exe`；渲染 bridge 实测
    `knowledge.backendStatus` 返回 semantic / FastEmbed / BGE / 512 / fallback=false，memoryCount=14；
    随包模型首次复制 90.8 MB 到隔离的 `WORKBENCH_MODEL_DIR`，bootstrap/项目/版本/文档/记忆/会话读取正常。
  - 安装包未配置代码签名（electron-builder 日志显示 no code signing certificate configured）；正式发布仍需签名与干净机器安装测试。

## 可配置记忆后端（外部 Embedding / 向量库）

- 新增 `memory_backend.py`：`normalize_config/get_persisted_config/save_persisted_config/redact_config/config_fingerprint/collection_names/resolve_top_k/MemoryBackend`。
  - Embedding：`fastembed` 本地 ONNX，或 `openai-compatible` `/embeddings`（endpoint base/完整、Bearer 运行时 Key 或环境变量、维度 auto/N、batch、timeout、maxInputChars、L2 normalize/关闭、失败重试与错误脱敏）。
  - VectorStore：`chroma-local` PersistentClient，或 `chroma-http` HttpClient（URL/tenant/database/headers/API Key）；HNSW typed configuration（metric、m、efConstruction、efSearch）。
  - 维度校验：拒绝不一致/无限/零向量，不做截断；`normalize=false` 保持原值。
  - 隔离：embedding+index identity SHA-256 指纹；默认配置沿用旧 `workbench_knowledge/workbench_memory` 并原地补齐 metadata；非默认使用 `_v2_<fingerprint12>` 新集合，旧集合保留可回滚。
- `sidecar.py`：
  - `_semantic()` 改用 `MemoryBackend.initialize()`；默认行为与原 FastEmbed+Chroma 一致，兼容旧 `_semantic()` tuple/embedder 形状。
  - `_distance_to_score(distance, metric)` 支持 cosine/l2/ip；知识库读取 topK/candidateK/minScore，记忆分层读取项目/版本/会话 topK。
  - 新增 RPC `memory_backend_get/save/status`；API Key 与普通配置分离持久化（`ai_memory_backend_secrets` 只存 safeStorage 密文），运行时解密；`memory_backend_get/save` 永远脱敏。
  - Python stdin 循环对 `memory_backend_status/search_knowledge/retrieve_memory/reindex_knowledge` 使用 worker 线程，使 RPC 内等待 Electron `safeStorage` 回复不死锁。
  - `fallback.policy=off` 或 `strict=true` 时后端不可用直接抛错，不再静默走哈希；允许 hash 时仍可降级；状态包含真实 mode/model/dimension/metric/hnsw/fingerprint/collections/count/error。
- Electron/UI：
  - `knowledge:backendStatus` 之外新增 `memory:backend:get/save` IPC 与 `knowledge.getBackendConfig/saveBackendConfig` preload；save 在 Electron 主进程用 `encryptLocalSecret` 加密 key，清空通过 `clearApiKey`。
  - `knowledge:search` 与 `control:send` 不再硬传 limit，使用配置的 topK。
  - 新增 `MemoryBackendSettings.tsx` 并在 AI 记忆 → 设定记忆渲染；可编辑 embedding provider/模型/维度/endpoint/API Key/env/normalize、vector store local/http/URL/tenant/database/key、metric/HNSW、topK/candidate/minScore/分层额度/降级策略并查看实际后端状态。
- 验证：
  - `test_memory_backend.py` 36 项：配置校验/持久化/脱敏/指纹、FastEmbed 本地、OpenAI-compatible mock、真实 `chroma.exe run` HttpClient、HNSW 参数、维度/归一化/错误；通过。
  - `test_memory_backend_sidecar.py` 3 项：真实外部 Chroma HTTP + loopback 4 维 embedding API，经 sidecar 存储/检索，topK 配置生效、指纹集合与 HNSW、严格维度错误显式返回、明文 key 不落库；通过。
  - `test_memory_backend_custom_headers.py` 4 项：Embedding/Chroma 自定义头与 `{apiKey}` 占位符、无密钥报错、持久化不存明文、默认 Bearer；通过。
  - 全部 Python unittest：170 项通过；Vitest：22 文件 / 127 项；typecheck/build 通过。
  - 真实 Electron（dev 构建，独立 profile）：设置 UI 实际渲染（15 inputs/4 selects），OpenAI-compatible 切换显示 endpoint/password 字段，保存成功；通过 IPC 加密保存 API key 后，`backendStatus` 仍语义可用，DB 中仅见 safeStorage 密文，清除后恢复空。经真实 Electron IPC 临时保存外部 4 维 embedding API + 外部 Chroma：状态 `semantic-openai-compatible-chroma-http`、dim4、fallback=false、HNSW 8/64/32、集合 `..._v2_d062c34349b4`、同步 17 条记忆向量成功；随后恢复默认 FastEmbed 本地并清空密钥。
- 自定义请求头增强：`embedding.headers` 与 `vectorStore.headers` 均支持 JSON 对象与 `{apiKey}` 运行时占位符；命中占位符时不自动追加 Bearer，缺少运行时 Key 时报清晰错误，持久化只保存占位符。UI 在两个 provider 的远程配置区都提供 JSON 编辑器与说明；`test_memory_backend_custom_headers.py` 4 项覆盖嵌入头/占位符/无密钥错误/持久化脱敏/Chroma headers 与 Bearer 默认。安装包随本轮重新构建。
- 配置说明增强：`MemoryBackendSettings` 内置默认展开的“配置说明与推荐”，覆盖维度默认值/增大减小权衡、本地与外部 Embedding、本地与外部 Chroma、normalize 与 cosine/ip/l2、HNSW 三参数、topK/candidateK/minScore/记忆分层额度、哈希降级与严格模式，并给出个人离线与外部模型的推荐起步组合；维度字段增加随 provider 变化的动态提示。UI 变更需重新构建安装包。
- 慢加载与低配优化：设置页改为先 `getBackendConfig` 立即渲染，不再在挂载时 `Promise.all` 等 `backendStatus` 加载模型；状态区提供显式“检测后端状态”，保存后状态检测后台运行不阻塞按钮。Embedding 新增 `threads`（FastEmbed 推理线程数，0=自动）与 UI 暴露 `maxInputChars`，低配可用 batchSize 8~16、threads 1~4、降低 topK/maxInputChars 或外部 API。维度说明更正：BGE-small-zh-v1.5 原生固定 512 维（约 2KB/条 float32，已很小），FastEmbed 不支持任意截断到 128/256/384；常见维度仅在外部模型/服务支持 `dimensions` 时有效，UI 对外部给出 128/256/384/512/768/1024/1536/2048/3072 输入建议，对本地提示原生维度限制。低维不会减少模型网络计算，仅输出向量存储/传输减少。
- 未做：外部 Qdrant/Milvus/pgvector 适配器；LLM reranker / RRF 自定义权重 UI。

## 已完成

- P0：stdio JSON Lines sidecar、Electron 按需启动/超时/退出清理、自动检测 `.venv` Python、TS 回退。
- P1：Chroma PersistentClient + BGE-small-zh-v1.5（fastembed ONNX 512 维）语义检索；
  FTS5 + 384 维哈希向量 fallback；知识库与记忆混合检索；记忆按 query 检索取代固定前缀。
- P2 读：`projects_list`、`versions_list`、`requirements_list`、`documents_list`、
  `business_units_list`、`document_folders_list`、`knowledge_status`、知识库检索/重建已接入；`bootstrap:get` 与
  `projects:versions`、`projects:list`、知识库 IPC、`control:send` 优先走 Python。
- `bootstrap:get` 优先走 Python 的只读集合：projects / versions / requirements / documents /
  businessUnits / documentFolders / sessions / flowCards / skills / workflows / environments /
  usageStats / sandboxItems / mcpServers / vaultEntries / boardColumns。
- P2 写（优先 Python、失败回退 TS，原记忆/产物刷新等 TS 副作用保留）：
  - projects：`projects_update`、`projects_set_current`
  - business units：`create_business_unit`、`update_business_unit`、`delete_business_unit`
  - versions：`create_version`、`update_version`、`set_current_version`、`delete_version`
  - requirement points：`add_requirement_point`、`update_requirement_point`、`delete_requirement_point`
  - requirements：`create_requirement`、`update_requirement`、`delete_requirement`、
    `confirm_requirement_design`、`save_requirement_design`、`append_requirement_history`、
    `set_requirement_document`、`save_requirement_plan`、`save_requirement_prototype`
  - documents：`create_document_folder`、`update_document_folder`、`delete_document_folder`、
    `move_document_folder`、`delete_document`
- P3 只读/会话先行：`control_sessions_list`、`control_messages_list`、`control_create_session`、
  `control_set_mode`、`control_session_stats`、`control_model_requests`、`usage_stats` 已优先走 Python
  （会话列表/消息列表/新建/切模式/会话统计/请求级日志/用量统计）；`bootstrap:get` 的
  sessions 与 usageStats 也优先使用 Python。
- P3 交付中心：`set_prototype_annotations` 设置写接口已优先走 Python（overview 组装仍在 TS）。
- P3 沙箱只读：`sandbox_items_list` 已接入 `bootstrap:get`（payload/result 解析、扩展审计字段保留）。
- P3 其它只读：`delivery_templates_list`、`mcp_audit_page`、`vault_audit_page` 已优先走 Python；
  `mcpServers` / `vaultEntries` / `boardColumns` 已接入 `bootstrap:get`。
- 续跑增量：board card create/update/delete/move；skill create/update/delete/versions；
  workflow CRUD/versions；capability restore；environment CRUD；vault list/delete；
  MCP server create/update/delete；requirement QA messages/records；version split candidates/list；
  document versions/restore；document update/create 以及此前列的版本/需求/文档写接口。

## 当前边界（宿主原生 / 非业务）

- 第 1–7 类业务能力已由 Python 主路径接管；所有非 Agent 业务 IPC 均有 Python 路径且已移除运行时 TS 业务回退。
- Electron 宿主原生能力仍必须由 TS/Electron 执行：workspace/profile 生命周期、原生文件对话框、应用更新、
  模型配置与密钥 hydration、clipboard、safeStorage 加解密。其中 safeStorage 由 Python 通过 `vault:decrypt` 宿主事件调用。
- 二进制渲染保留为宿主工具：DOCX 使用 Node `docx` 库、PDF 使用 Chromium `printToPDF`、PRD 截图使用 hidden BrowserWindow；
  业务正文、交付状态/确认/模板/审查/截图计划与元数据在 Python。
- `src/main/legacy/` 的 `agent.ts`、`workflowRunner.ts`、`mcp.ts` 仅用于历史兼容测试，生产 bundle 不包含其运行时依赖；
  `mcpError.ts` 为 IPC 所需轻量错误类。TS `db.ts` 仍作为宿主编排/测试数据库封装，但上述业务的运行时回退分支已删除。
- 第 8 类 Windows 打包已完成：PyInstaller onedir sidecar + electron-builder `extraResources` + NSIS 安装包；详见下方“Windows 打包”。
- 发布级验证：已完成从打包后的 Electron 可执行文件启动并调用随包子进程的 smoke test；未做正式代码签名、干净机器安装/卸载矩阵等发布验收。

## 验证

- `pnpm typecheck`：通过
- 开发态 `pnpm build`：通过（`out/`、preload、renderer）
- `python -B test_sidecar.py`（系统 Python，fallback）：4 项通过
- `python -B test_domain_writes.py`（内存 SQLite 领域写冒烟）：3 项通过
- `.venv\Scripts\python.exe -B test_semantic.py`（Chroma + BGE）：1 项通过
- vitest 全量：22 个文件 / 127 项测试通过（含 Python 领域工具全链路、逐请求用量、压缩归档、暂停→确认/拒绝→Python 续跑、
  MCP 冻结目录/只读桥接/写暂停续跑/失败阻断、记忆设置与版本拆分、工作流执行与调度、代码库扫描/CRUD 端到端用例）
- venv Python 全量 unittest discover：127 项通过（含交付中心规格/模板 36 项、文档导出 13 项、MCP 客户端 22 项、自动填充服务 12 项新增测试）
- 开发态 `pnpm typecheck`、`pnpm build`：通过
- 真实 Electron（构建产物，独立 profile/workspace，本地模拟模型）：执行模式默认无环境变量走 Python；
  已实测暂停→落库 sandbox+paused_turn→确认执行删除→`continuePausedTurn`→最终回复与请求日志刷新；
  以及拒绝路径（`USER_REJECTED`）→文档保留→续跑→最终回复。会话 transcript 在暂停安全边界只保留到用户消息，
  续跑后按原始 assistant tool_calls → tool result → assistant 的顺序闭合；确认/拒绝两条会话的 Aggregate 用量 = 两次逐请求之和。
- 真实 Electron + 真实 stdio MCP SDK 服务（fixture）：Python 冻结并下发 `mcp__<serverId>__echo/mutate`；
  只读 `echo` 经 Python→Electron 宿主桥调用真实 MCP 服务并返回 `echo:hello`，写入 transcript 与审计；
  写工具 `mutate` 由 Python 暂停、Electron 沙箱确认后执行真实 `mutated:hello-write`、Python 续跑完成，审计 step/toolCallId/session 闭合。
  最终 Electron 构建后 `out/main/index.js` 不再包含 Agent TS 运行时（仅类型引用），主路径不依赖 `runAgent`。
- 真实 Electron 记忆链路：`control:send` 的 Python Agent 通过 `workbench_create_requirement` 创建需求并完成回复后，
  turn 后处理经 `refresh_session_memory` 写入会话记忆（当前任务/最近用户输入/最近回复结论）；
  `memory.overview` 经 Python 自动产出项目学习记忆第 1 版并为 7 个内置技能追加项目补充层；
  `memory.evolve('manual')` 产出第 2 版，`memory.evolutionHistory` 与 `memory.rebuild` 均返回 Python 结果；
  7 个内置技能各只有一个 START/END addendum 块且迭代标记为第 2 版。Python 集成测试还验证了证据变化自动升到下一版、重复刷新不再写版本、自定义技能不被改写。
- 真实 Electron 记忆设置/版本拆分：`memory.settings` 读取默认值、`memory.saveSettings` 整量/部分更新并回读一致；
  `projects.splitVersion` 由 Python 创建新版本（ID 前缀 `version_`、日期 `今天`、同一业务单元）、移动需求点并写
  `version_splits`、需求拆分历史和 point history；拆分后候选仅余未移动点，`requirements.get`/`projects.versions`/
  `projects.versionSplits` 均可回读；后续 Python `memory.overview` 经 TS 记忆刷新未产生重复进化版本。
- 真实 Electron 工作流：`workflows.create` + `workflows.run` 经 Python 执行两步工作流，
  输出透传（整理输入 → 生成结论）、`workflows.listRuns` 回读步骤日志和 usage（50 tokens / ¥0.00012 / cache 10）；
  创建每日到期工作流后，由 Electron 调度器触发 Python `workflow_scheduler_tick` 实际跑出 `定时运行` 记录；
  同一每日工作流受 `lastRunAt` 防止当天重复执行，禁用后不再运行。
- 真实 Electron 代码库索引：`memory.createRepository` 添加本地样例仓库后 `memory.indexRepositories` 经 Python 扫描，
  无错误写回索引：7 文件、React / Ant Design / TypeScript / Zustand / React Router / Vitest，
  检出 4 路由、3 接口（含 ipc）、ScannerRecord 数据模型、ScannerCard/Dashboard 组件、完整设计令牌与原生 CSS 约束；
  `memory.overview` 回读 indexed=true。Python/TS 扫描器对相同样例与纯文件夹的 JSON 输出严格一致。
- 真实 Electron 代码库管理：`memory.createRepository` 创建（含业务单元绑定/enabled=false）、
  `memory.updateRepository` 改名/模块/描述/enabled/解除业务单元绑定、`memory.branches` 枚举本地分支、
  `memory.indexRepositories` 通过 Python sync+scan+索引写回（errors=[]、7 文件、React/AntD/设计令牌）、
  `memory.listRepositories` 回读、`memory.removeRepository` 删除及连带单元绑定清理全部通过。

## 回退策略

所有已接入的读/写/检索 IPC 均先调 `pythonRequest`，返回 null 或抛错时回退原 TS 实现；
Chroma / fastembed 不可用或模型加载失败时 sidecar 内部回退 FTS5 + 384 维哈希精确检索；
回退不需要用户操作。

**Agent 执行路径**：`execute / plan / qa` 的 `control:send`、`continuePausedTurn` 与沙箱确认的 workbench 工具执行均走 Python，
已无 TS Agent 回退；Python sidecar 失败时返回错误/失败状态，不静默改走 `runAgent`。TS `agent.ts` 仅保留给历史回归测试，
生产 IPC 只引用其类型。

## Agent 运行时迁 Python（execute 已默认切换）

- 已新增纯 Python 底座：`ai_client.py`（OpenAI 兼容流式/非流式、usage/成本）、
  `tool_catalog.py`（确定性工具目录/SHA-256）、`compaction.py`（上下文压缩/工具输出裁剪）、
  `agent_loop.py`（模型↔工具循环、token/status/tool 回调、usage/metrics、append-only transcript 安全边界、
  P0 pause/resume、上下文压缩/溢出重试、逐请求模型用量回调）。
- 方案定义：`workbench_tools_schema.json`（34 个工具，从 TS 导出）+ `workbench_tools.py`。
- 工具执行器：**34/34 已迁**。本轮补齐 `get_existing_functionality`、`create_project`、`create_document`
  （autoClassify + 业务单元/版本目录）、BRP 生成/保存、PRD 生成/保存、原型增量生成、跨版本风险检查；
  `get_context` 补齐 existingFunctionality 与 codeRepositories。新增确定性 Python 模块
  `project_intelligence.py`、`prototype_generator.py`、`prototype_refinement.py`、
  `prototype_annotations.py`、`workbench_domain.py`；原型/注释静态模板与内置技能种子随 Python 后端分发。
  `get_memory` 已补 Python 的 `refresh_project_memory` / `refresh_version_memory`：刷新项目六类记忆与版本需求/摘要记忆。
- sidecar：`agent_event_probe`、`agent_tool_execute`、`agent_run_loop`、`agent_run_context`（默认只读工具）、
  `agent_resume_context`、`agent_cancel`（迭代边界取消）；Agent RPC 在独立线程运行，主循环保持可响应；stdout 写锁保护。
  control 消息落库/标题更新、记忆设置/列表读取、PRD/需求详情/工具输出读取。
- Electron 传输：`pythonSidecar.onPythonSidecarEvent` 接收主动 JSON 事件并转换为现有 `control:stream`；
  `control:send` 的 **execute / plan / qa 均走 Python**；并新增双向宿主调用：Python 发 `agent:mcp_call`，
  Electron 用现有 `McpManager` 调用真实 MCP SDK 客户端，再经 stdin `__host_response` 回传，Python 继续持有循环与超时/阻断/审计。
- Python 已迁移 `agent_context.py`：system prompt、九层运行时上下文、append-only 初始消息组装；
  修复已存 transcript 后追加新用户消息；`flowrag.py` 已接；工具结果 JSON 包装、catalog 条目描述与冻结校验与 TS 对齐。
- P0 暂停/续跑：Python `pausedState` 带 `runtime: python` 与冻结 catalog；Electron `persistPausedTurn` 原子写
  paused_turn + sandbox；确认时由 Python `agent_tool_execute` 执行 workbench 工具，拒绝时不执行并写 `USER_REJECTED`；
  `continuePausedTurn` 调 `agent_resume_context`，按原始 tool_call 顺序补结果后续跑。
  `control:stream` 的 token/status/tool/done 驱动真实 Electron UI；确认/拒绝后前端刷新消息、会话统计、请求日志与沙箱状态。
- 上下文压缩接入主路径：每轮请求前裁剪/落盘工具输出；超阈值用 warm-prefix 摘要压缩，压缩前 gzip 归档，
  重置后重新注入运行时上下文层；上下文超限错误强制压缩重试；保留取消与迭代预算跨暂停累计。
- 逐请求模型用量接入主路径：每次 conversation/compaction provider 调用写 `model_request_usage`
  （含缓存口径、成本、耗时、catalogHash/formatVersion、compacted），恢复后聚合 `model_usage` 只记续跑增量，避免重复计数。
- Python 直接写工具成功/失败后会同步刷新知识索引并写扩展 `mcp_audit`（含 session/turn/step/tool 状态）。
- 记忆子系统进一步 Python 化：`project_intelligence.build_project_learning_evolution` 与
  `workbench_domain.evolve_project_knowledge` 迁移证据指纹、已确认规则、设计基线、7 个内置技能 addendum、
  capability 版本与 `memory_evolution_runs`；无证据/证据未变/证据变化/强制 evolve 语义与 TS 对齐。
  `refresh_session_memory` 写入会话上下文并同步检索；`control:send` 与续跑的 turn 后处理已优先调用 Python。
  Electron 的 `memory:overview` / `memory:rebuild` / `memory:evolve` / `memory:evolutionHistory` 已 Python 优先、失败回退 TS。
  `memory:settings:get/save` 已 Python 优先；`save_memory_settings` 支持整量/部分更新并保留其余字段。
  `projects:splitVersion` 已 Python 优先：迁移 `split_version_points`（新版本/已有版本/未排期目标、同业务单元校验、
  需求点去重与归属校验、point version_history、requirement_history、version_splits 记录），失败回退 TS 并继续刷新版本产物/风险。
- 工作流执行迁到 Python：`run_workflow` 实现多步骤循环、上一步输出传递、两步重试、demo 演示输出、
  usage/缓存/成本累计、`workflow_runs` 持久化与聚合 `model_usage` 记录；失败返回 handled error，Electron 不重复整轮执行。
  `workflow_runs_list` 读取运行历史；`workflow_scheduler_tick` 迁移每日工作流到期判断/当日去重/执行异常隔离，
  Electron 调度器每轮优先调用 Python，sidecar 不可用才回退 TS。
  已评估交付中心：`delivery:generateBrp/Prd` 与 Agent 工具不同，额外依赖模型/模板契约、结构解析、强约束预检、
  交付确认与截图捕获，不能直接替换为已有的 Python `generate_brp/generate_prd`；继续保留 TS，作为下一批独立迁移。
- 代码库扫描器迁到 Python：新增 `code_index.py`（文件遍历/忽略目录/600 文件上限、package 依赖识别、
  framework/uiLibrary/stack/frontendConstraints、模块统计、路由/接口/ipc/表模型/组件提取、
  readme、入口文件、核心链路、设计令牌与布局画像）。`repositories:index`、后台加载队列、更新预览与 applyUpdate
  的扫描步骤均优先调用 Python `scan_code_repository`，失败回退 TS。
- 代码库模块继续迁到 Python：`sync_code_repository`（本地/在线仓库同步、分支缓存克隆、Git 错误包装）、
  `list_repository_branches`（本地/远端分支枚举与排序）、仓库 CRUD（`create_code_repository` /
  `update_code_repository` / `remove_code_repository`、业务单元多对多绑定、remote URL/默认路径校验）、
  `save_code_repository_index` 与 `code_repositories_list`。Electron 的仓库 list/branches/create/update/remove、
  索引写回、同步与扫描均改为 Python 优先、TS 失败回退。
- 项目导入导出迁到 Python：新增 `export_project`（schemaVersion=1 bundle、全量业务表与顺序、MCP env 脱敏为 `{}`）
  与 `import_project`（校验格式、创建空项目后清空种子数据、重建业务单元/版本/需求/点/历史/文档/目录/关联/PRD/
  看板/代码库及单元绑定/技能/工作流/MCP 的 ID 映射与时间字段）。Electron `projects:exportProject/importProject`
  保留原文件对话框，序列化与导入逻辑改为 Python 优先、TS 回退。
  集成测试验证 Python 导出 JSON（去除 exportedAt）与 TS `exportProject` 深度相等；Python 导入后名称/项目保留、
  版本当前标记、需求点、文档关联、代码库索引、看板卡片、技能/工作流数量与 MCP 环境脱敏均正确。
- MCP 接入 Python 主路径：每轮开始时从 Electron 取 `listConnectedTools()` 的只读清单，Python `tool_catalog` 生成
  `mcp__server__tool` 名称、定义与冻结路由；只读工具可跨模式调用，非只读工具在执行模式进入 sandbox P0 暂停；
  `MCP_SERVER_UNAVAILABLE` / `MCP_TOOL_NOT_ALLOWED` 本轮按 server/tool 阻断并审计，状态随 pausedState 持久化，下一轮可重试。
  MCP 长连接仍由 Electron TS `McpManager` 持有，这是宿主边界而非 Agent 回退。
- 大规模业务入口继续迁到 Python：`requirements:aiBatch`（demo 拆行/模型 JSON 解析/usage 聚合/上限30）、
  `requirements:analyzeDesign`（现有功能匹配、影响矩阵、流程回退、模型增强与待确认保存）、
  `requirements:get/generatePrototype`；`prd:get/generate/save/restore/revisions` 与截图写回、
  `brp:get/generate/save`、`manual:get/generate/save`（完整生成器与手动保存）；
  `prototypes:list/generateVersion`、`memory:risks/generateRisks`、`search:global`、`projects:create/delete`；
  `capabilities:exportTemplate/importTemplate/uploadSkill`（含 JSON/Markdown/frontmatter Skill 解析）；
  代码库 `updatePreview/applyUpdate/discardUpdate`（记忆片段 diff、分支索引应用、Python pending 状态）。
  新 RPC 全部 Python 优先、TS 回退；新增综合测试覆盖文档/历史/风险/原型/批量需求/设计分析/检索/项目删除/能力模板。
- 当前仍未迁：交付中心生成/确认/评审/导出、Word/PDF/Markdown 文档导出、PRD 截图捕获/读取、
  代码库后台加载队列/代码理解文档、MCP 连接管理实际连接与 SDK 长连接、密码箱加解密/查看/导入导出/
  自动填充、非 Agent IPC 的 TS 回退/协调层清理、历史 `agent.ts` 删除、最终打包。
- 密码箱存储层迁到 Python：新增 `create_vault_entry` / `update_vault_entry` / `export_vault` / `import_vault`、
  `record_vault_audit` 与加密密文只读 RPC；支持权限/域名规范化、密码更新时间、审计、环境映射与密文备份导入。
  Electron 的 vault create/update/export/import 已 Python 优先；reveal/copyPassword 的条目读取、密文读取和审计
  已走 Python，密码解密仍必须由 Electron `safeStorage` 完成（不可伪造的宿主安全边界）。
  集成测试验证密文原样保留、权限/域名归一、审计写入、导出与 TS bundle 一致、跨项目导入。
- 代码库理解文档生成与项目 Markdown 导出迁到 Python：新增 `refresh_code_understanding_document`
  （按启用仓库的索引生成/更新「代码库理解」文档，包含来源、分支、核心设计、约束、流程、路由/组件/接口/模型与 README），
  Electron 所有创建/更新仓库、单元、索引、applyUpdate、后台队列后的刷新均优先调用 Python；
  新增 `documents:export` 单文档 Markdown 与 `documents:exportAll` 项目 Markdown 组装 RPC，文件对话框/复制原文件仍由 Electron 宿主处理。
  测试验证仓库改名后的理解报告回读、单文档与全部文档导出内容/数量。
- TS 回退清理第一批：历史 `agent.ts` 与 `workflowRunner.ts` 已移入 `src/main/legacy/`，
  仅由历史回归测试及 `import type` 引用，生产构建不包含 LangGraph Agent 或 TS 工作流执行器；
  `workflows:run` 与 `workflowScheduler.ts` 已删除运行时 TS 回退，Python sidecar 不可用时明确报错/下个调度 tick 重试。
  历史回归测试的导入路径已更新，全部 126 项 Vitest 通过；构建产物检查确认不包含 LangGraph/旧工作流标记。
- 交付导出的业务内容迁到 Python：新增 `document_export.py`（规范 Markdown、确认记录/证据、
  截图附录、可打印 HTML、目录/标题锚点等），`delivery_export_prepare` 返回文档内容与 base64 截图，
  Electron `delivery:export` 的正文不再在 TS 构建；保留 Electron docx/Chromium PDF 的二进制渲染边界。
  该模块 13 项测试含真实 TS/marked 生成的黄金文件，Markdown/HTML 字节一致。
- 密码箱自动填充服务的候选筛选迁到 Python：新增 `vault_fill_candidates`（http/https 校验、域名后缀/通配、
  允许自动填充权限、环境名映射、加密密文传入），`vaultFillServer.ts` 凭据路由优先由 Python 匹配，
  Electron 只负责安全解密、HTTP 响应与审计回退。
- 代码库后台加载队列状态机迁到 Python：新增 `code_load_start` / `code_load_status`，Python 负责请求去重、
  仅启用仓库过滤、顺序同步/扫描/索引写回、分支更新、进度快照、错误累计与完成状态，并在每个仓库后刷新
  项目记忆、版本记忆、代码库理解文档；Electron `repositories:startLoad/loadStatus` 优先调用 Python，
  Python 不可用时保留原 TS 队列回退。集成测试验证单仓库加载完成、状态快照回报、错误为空。
- MCP stdio 连接管理迁到 Python：新增 `mcp_client.py`（newline JSON-RPC、initialize/tools.list/tools.call、
  白名单过滤、readOnlyHint/inputSchema、后台 reader 线程、60/30/90 秒超时、错误码/next_turn、子进程清理与 atexit）。
  Electron `mcp:statuses/connect/disconnect/callTool` 对 stdio 服务器优先使用 Python，remote SSE/HTTP 仍回退 TS SDK；
  Agent `control:send` 合并 Python 已连接工具到冻结目录，Python `_call_mcp_host` 优先调用本地 Python 连接，
  暂停续跑 MCP 动作也优先 Python；原有 TS SDK 路径保留用于测试/远程传输。
  真实 MCP SDK fixture 测试覆盖连接、工具发现/过滤、schema/readOnly、echo 调用、未授权 mutate、断开、不可用错误。
- 清理代码库加载队列的 TS 回退：删除 ipc.ts 中的 codeLoadQueue/codeLoadRunning/codeLoadJob 状态、
  enqueueCodeLoad/runCodeLoadQueue 调度函数与 startLoad/loadStatus 回退分支；队列完全由 Python 持有，
  sidecar 不可用时明确报错。MCP stdio 已由 Python 客户端接管。
- MCP Streamable HTTP（transport='http'）迁到 Python：Python 客户端用 stdlib urllib POST JSON-RPC，
  支持 application/json 与 text/event-stream 响应、Mcp-Session-Id 捕获回传、协商后的 MCP-Protocol-Version、
  initialize/initialized（202 无 body）/tools.list/tools.call、SSE 多行 data/通知/错误/批次与超时错误映射。
  Electron 的 statuses/connect/disconnect/callTool 与 Agent 目录/调用/暂停续跑对 stdio + http 走 Python，
  4 项新增 HTTP mock 测试（JSON/SSE 流程、会话/协议头、白名单、JSON-RPC 错误、503、initialize/call 超时）。
- MCP legacy HTTP+SSE（transport='sse'）也迁到 Python：GET SSE 流、endpoint 相对/绝对解析与同源校验、
  POST 到 endpoint、协议头、从 message 事件异步按 id 分发、心跳/注释/多行 data、服务断开状态、超时与错误。
  Electron 三种 transport 现在均优先 Python；`mcp:connect` 的已连接判断也读取 Python 状态，避免重复确认。
  8 项新增 SSE mock 测试覆盖并发、超时、错误恢复、跨源拒绝、POST 诱饵、断流等；Python MCP 客户端总计 22 项。
- 清理密码箱 TS 回退：vault list/create/update/delete/reveal/copy/export/import 的 Python 不可用分支改为明确报错，
  不再回退 db 的 vault CRUD/审计；密码加解密仍由 Electron safeStorage（不可迁移的安全边界）。
- 自动填充 HTTP 服务迁到 Python：新增 `vault_fill_server.py`（ThreadingHTTPServer、127.0.0.1 随机端口、
  secrets token + hmac 比较、CORS/health/status/credentials、每请求独立 sqlite 连接、域名通配/后缀匹配、
  allowAutoFill、调用宿主解密回调、仅成功解密后审计与返回）；新增 `vault_fill_start/status/stop` RPC。
  Electron `vaultFill:*` 优先 Python；Python 发 `vault:decrypt` 宿主事件，由 Electron safeStorage 解密回复。
  12 项 Python HTTP 单测 + 真实 Electron 验证（start/status、health、Bearer 401、匹配返回 alice 明文密码、
  不匹配 []、stop 后端口关闭）通过。TS `VaultFillServer` 仅保留为 sidecar 不可用回退。
- PRD 截图编排迁到 Python：`prd_screenshot_plan` 负责保证版本原型存在、去除标注、给出截图目录；
  Electron 仅保留 hidden BrowserWindow 截图与写 JPEG 宿主操作；`prd_screenshot_finalize` 在 Python 中完成
  screenTitle→screenModel/需求映射、路径/ID/capturedAt 生成并保存 PRD screenshots。集成测试覆盖 plan 标注移除、
  finalize 需求标题与文件路径、PRD screenshots 回读。
- MCP TS SDK 运行时归档：`mcp.ts` 移入 `src/main/legacy/mcp.ts`，仅历史兼容测试使用；
  `ipc.ts` 删除 `new McpManager()`，所有 mcp:statuses/connect/disconnect/callTool、Agent mcpTools 目录、
  暂停续跑 MCP 动作均无 TS 回退、只读 Python 状态；若 Python 意外走 legacy 宿主回调，Electron 立即返回
  `MCP_SERVER_UNAVAILABLE` 而不是启动第二套 TS 连接。旧宿主桥清理不再调用 TS `disconnectAll`（Python 侧 atexit 清理）。
  `McpToolError` 拆到独立轻量 `mcpError.ts`，IPC 只 `import type` 旧管理器；构建产物检查
  `PROD_HAS_MCP_SDK=False`、`PROD_HAS_LEGACY_MCP=False`、`PROD_HAS_LANGGRAPH=False`。
- 交付中心 IPC 回退清理：delivery overview、setPrototypeAnnotations、全部模板管理、generateBrp/generatePrd、
  confirm 的运行时 TS 回退分支删除；Python 校验错误以 `handled/error` 返回并直接抛给渲染层；
  TS 中旧的交付生成/状态判定大段代码已从 ipc.ts 移除。二进制 DOCX/PDF 渲染与交付内容构建仍保留为宿主工具。
- 只读 IPC TS 回退清理（第二批）：projects:list/versions、全局搜索、原型摘要、需求详情、需求 QA 消息/记录、
  PRD get/revisions、BRP get、manual get、文档版本、知识库状态、风险列表、代码库列表/分支、技能/工作流版本、
  会话消息的 `|| db.*` 回退全部改为 Python 不可用即明确报错；空列表/null 合法结果仍按 Python 返回值透传。
  代码库理解文档刷新 helper 也移除 TS 回退。
- 写接口与内部 helper TS 回退清理（第三批）：引入 `requirePython` 断言，以下路径在 Python 不可用时明确报错，
  不再调用 TS db：代码库 scan/sync/saveIndex、项目 import/create、global search、setCurrentVersion、
  splitCandidates/splits/splitVersion、board card CRUD/move、需求点查询、原型生成、PRD generate/save/restore、
  BRP generate/save、manual generate/save、文档目录 create/update/move、记忆 settings/save/overview、风险生成、
  代码库 create/update、文档 Markdown 导出、skill/workflow create/update、capability restore、MCP create/update/audit page、
  environment create/update、vault audit page、session create/list/stats/requests/setMode。
- 写接口 TS 回退清理（第四批）：项目 setCurrent/update/delete、业务单元 create/update/delete、
  版本 create/update/delete、需求 create/addPoint/update/delete/updatePoint/deletePoint/setDocument/
  saveDesign/confirmDesign/savePlan/savePrototype/addHistory、文档 create/update/delete/deleteFolder/restoreVersion、
  仓库 delete、技能/工作流/MCP/环境 delete、导出全部文档内容、需求创建详情读取、
  以及交付模板导入返回的 library 回退均改为 `requirePython`/显式抛错。IPC 中已无 `|| db.*` 的写操作回退。
- 记忆刷新协调层迁到 Python：`refreshProjectMemorySafe`、`refreshVersionMemorySafe`、
  `refreshAllVersionMemoriesSafe`、`refreshVersionArtifacts`、`refreshRequirementArtifacts` 改为 async，
  IPC 约 80 个调用点全部 await；记忆刷新走 Python `refresh_project_memory`/`refresh_version_memory`，
  版本风险使用 Python `memory_generate_risks` 后刷新版本记忆，不再调用 TS `db.refresh*Memory`/generateVersionRisks。
  `memory:rebuild`、`memory:evolve`、`memory:evolutionHistory`、知识库检索移除 TS 回退；会话记忆仅 Python。
- bootstrap:get 严格 Python 读取：projects/versions/requirements/documents/businessUnits/documentFolders/
  sessions/flowCards/skills/workflows/environments/sandboxItems/mcpServers/vaultEntries/boardColumns、usageStats、
  当前 PRD 全部由 Python RPC 返回，删除原先的 TS 初始化值与 catch 回退；无 project 时合法空集合/null 保持。
  模型配置/密钥 hydration、当前 workspace/project 上下文等 Electron 宿主状态仍由 TS 提供。
- 知识库与最后的内存 TS 残留清理：新增 async `reindexKnowledgeWithPython`，所有文档创建/更新/删除、导入、
  Agent 续跑后的索引刷新改为 Python `reindex_knowledge`；`control:send` 的预检索只用 Python `search_knowledge`，
  TS `searchKnowledge`/`reindexKnowledge` 不再在 IPC 运行时执行。删除只用于返回类型的旧 `memoryOverview` TS 实现，
  改为纯类型 `MemoryOverviewSnapshot`；IPC 中已无 `db.refresh*Memory`、`db.generateVersionRisks` 或 TS
  知识库检索/重建回退（仅 legacy 测试和宿主原生模块保留 TS 实现）。
- 交付中心主体迁到 Python：新增纯 Python `delivery_spec.py`（上下文、结构化解析/校验、overview、确认证据、
  本地 BRP/PRD 草稿、模型消息构造/解析、预检、语义审查解析/持久化）与 `delivery_templates.py`
  （模板库、BRP/PRD 模板导入激活、优化建议/接受/忽略）。Electron 的 delivery overview、
  模板全套接口、BRP/PRD 本地/模型生成、确认、语义审查已 Python 优先；模型调用、usage、草稿保存、
  结构设置、审查持久化均在 Python。模板测试 15 项 + 规格测试 21 项，均与 TS 做差分校验。
  仍保留 TS 回退及 Electron 截图/导出宿主边界；交付导出的二进制格式和 PRD 截图捕获仍待继续。
