# 贡献指南

感谢你愿意改进 AI 工作台。

## main 分支保护

默认分支 `main` 已启用 Ruleset：

- 除仓库所有者 [@wkmit](https://github.com/wkmit) 外，其他人不能直接向 `main` 推送、强推或删除分支。
- 外部贡献者请先 Fork 仓库，在 Fork 中创建功能分支，再向 `wkmit/ai-workbench` 的 `main` 提交 Pull Request。
- 每个 Pull Request 至少需要 **1 个批准（Approve）**；新的推送会使旧批准失效，并且需要最新的推送获得批准。
- 所有审查对话必须解决（Resolved）后才能合并。
- 允许 Merge commit、Squash 和 Rebase 三种合并方式。

## 开发流程

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

提交 Pull Request 时请说明改动目的、主要实现与验证方式。不要在 Issue、PR 或提交中附带 API Key、访问令牌、私钥、用户工作空间数据或本地数据库。
