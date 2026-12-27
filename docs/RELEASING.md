# 发布与自动更新

## 发布新版本

1. 同步修改根目录 `package.json` 与 `apps/desktop/package.json` 的 `version`，并更新 README 中的版本说明。
2. 本地验证：

   ```bash
   pnpm install --frozen-lockfile
   pnpm typecheck
   pnpm test
   pnpm build
   ```

3. 提交并推送 `main`，然后推送同版本标签：

   ```bash
   git add .
   git commit -m "Release v0.12.1"
   git push origin main
   git tag v0.12.1
   git push origin v0.12.1
   ```

4. 在 GitHub 仓库的 **Actions → Build desktop installers** 查看构建；完成后在 [Releases](https://github.com/wkmit/ai-workbench/releases) 下载或核对资产。

也可以在 Actions 页面手动运行 `workflow_dispatch` 做跨平台构建验证；手动运行不会创建 Release。

## 工作流产物

工作流：`.github/workflows/release.yml`

| Job | Runner | 产物 |
| --- | --- | --- |
| `windows-x64` | `windows-latest` | `AI-Workbench-<版本>-win-x64.exe`、`.exe.blockmap`、`latest.yml` |
| `macos` `arm64` | `macos-latest`（Apple Silicon） | `AI-Workbench-<版本>-mac-arm64.dmg`、对应 `.zip` / blockmap、`arm64-mac.yml` |
| `macos` `x64` | `macos-15-intel` | `AI-Workbench-<版本>-mac-x64.dmg`、对应 `.zip` / blockmap、`x64-mac.yml` |
| `publish` | `ubuntu-latest` | 仅 `v*` 标签触发：用 `GITHUB_TOKEN` 创建 Release 并上传所有产物 |

Windows 的 PyInstaller sidecar 和 Electron 安装包在 Windows 上原生构建；macOS Intel 与 Apple Silicon 分别在对应架构的 macOS runner 上构建 sidecar，避免把错误架构的 Python 运行时打进安装包。

## 更新清单与通道

electron-builder 的 `publish` 配置使用 GitHub provider：`wkmit/ai-workbench`。构建时会随安装包生成更新清单，并由发布作业上传到同一个 Release。

- Windows：`latest.yml` 描述 NSIS 安装包，blockmap 用于差分下载。
- macOS Apple Silicon：`electron-builder --config.publish.channel=arm64` 写入 `arm64-mac.yml`，应用内 `app-update.yml` 同步记录通道。
- macOS Intel：`electron-builder --config.publish.channel=x64` 写入 `x64-mac.yml`。
- macOS 使用 `.zip` 做应用内更新，`.dmg` 用于首次安装；不要只上传 DMG 而漏掉 ZIP 和清单。
- 两个 macOS 架构分开构建、分开写不同通道清单，避免并行 job 相互覆盖同一个 `latest-mac.yml`。

应用内入口：**设置 → 工作空间 → 自动更新**。流程为「检查更新 → 下载更新（显示进度）→ 重启并安装」。仅当远端版本高于当前 app 版本时提示更新；开发模式返回提示，不发网络请求。`WORKBENCH_UPDATE_URL` 可作为自建 generic 更新源覆盖默认 GitHub provider。

## 代码签名（可选但推荐）

公开的 `v0.12.0` 构建是未签名预览版。要消除系统警告并在 macOS 上可靠自动安装更新，需要在仓库 **Settings → Secrets and variables → Actions** 配置证书相关 secrets，并在工作流中传入 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 等变量（electron-builder 会读取相应环境变量）。

没有证书时工作流仍然能构建并发布；Windows SmartScreen 可能要求「更多信息 → 仍要运行」，macOS 需右键「打开」。不要将证书、私钥、PAT 或 Apple 密码提交进仓库。

## 常见问题

- Release 页面只有构建产物而没有源码附件：GitHub 会自动提供源码 ZIP；Release 资产由发布 job 上传。
- 应用内检查更新失败：确认 Release 不是草稿、`latest.yml` 或对应 `*-mac.yml` 已上传且网络可访问 GitHub。
- macOS Intel / Apple Silicon 的清单不要混用：应用读取的是与自身架构对应的 `x64-mac.yml` / `arm64-mac.yml`。
- 修改了 `publish` 的 owner / repo 时，同步检查工作流中的仓库和 README 的 Release 链接。
