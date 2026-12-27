# Python retrieval sidecar（v1 第一切片）

`sidecar.py` 是 Electron 主进程按需启动的本地进程，通过 stdin/stdout 的 JSON Lines 协议通信，
不监听端口、不依赖额外服务，也不要求用户安装第三方 Python 包（当前只用标准库）。

## 已实现

- `health`：返回运行时与向量维度信息。
- 持久化派生索引：`py_retrieval_vectors`（Float32 BLOB 向量 + 元数据 + 内容哈希）与
  `py_retrieval_fts`（FTS5 关键词索引，中文使用 1/2/3-gram token）；
  `sync_knowledge` / `sync_memory` 在每次查询前按内容哈希增量同步，删除已失效条目。
- `search_knowledge`：在持久化向量上做 `0.65 × 余弦 + 0.35 × 关键词覆盖率`，并对 FTS5
  BM25 命中条目加权，返回 top K；Electron 侧失败时回退原 TypeScript `searchKnowledge`。
- `retrieve_memory`：同步 `memory_items` 到向量+FTS 索引，按 `project / version / session`
  元数据过滤后按同一混合分数取 topK（project 5 / version 5 / session 2）；取代固定前缀注入。
- `knowledge_status` / `reindex_knowledge`：Python 接管知识库切块、哈希 embedding 与索引重建；
  Electron `knowledge:status / reindex / search` IPC 均优先走 sidecar，失败回退原 TS。
- 语义路径：venv 内安装 `chromadb` + `fastembed` 后，首次查询自动加载
  `BAAI/bge-small-zh-v1.5`（ONNX，512 维，缓存在 `python_backend/models/`），
  知识/记忆分别写入 `chroma` 持久化集合 `workbench_knowledge` / `workbench_memory`，
  查询走 Chroma HNSW 余弦；Chroma 或模型不可用/报错时自动回退 FTS5+384 维哈希。

## 仍待完成（v1 后续切片）

- 语义路径目前使用 fastembed（ONNX）而不是 sentence-transformers：避免 PyTorch 带来数 GB 体积；
  模型同为 BAAI/bge-small-zh-v1.5。首次加载模型可能需要数秒，Electron 请求超时为 30s。
- 向量为 Chroma 托管，Python 侧不再逐条扫描 Chroma 集合；哈希 fallback 仍保留精确扫描。
- PyInstaller/Nuitka 打包与 electron-builder `extraResources` 配置，随安装包分发；
  开发态使用 `WORKBENCH_PYTHON` 或 PATH 中的 `python`。
- 将项目/需求/文档等核心领域 API 迁入 Python（P2）以及 Agent/交付中心等（P3）。

## 开发验证

```powershell
python -B -m py_compile apps/desktop/python_backend/sidecar.py
```

协议示例：

```json
{"id":1,"method":"health","params":{}}
{"id":2,"method":"search_knowledge","params":{"projectId":"p1","query":"审计导出","limit":4}}
{"id":3,"method":"retrieve_memory","params":{"projectId":"p1","sessionId":"s1","versionId":null,"query":"审计导出"}}
```
