# 单扩展发布

每个扩展独立递增版本。发布标签使用 `<name>-v<version>`，例如 `symbolgo-v1.0.2`。导入的历史标签位于 `archive/<name>/`，新流程按扩展名和版本定位清单、变更日志及 VSIX。

## 本地验收

1. 修改目标扩展的 `package.json` 版本和 `CHANGELOG.md` 中对应的 `## <版本>` 小节。
2. 在根目录运行 `pnpm release:plan <标签>`，核对扩展名、版本、发布说明和预期文件名。
3. 运行 `pnpm --filter <扩展名> package`，在 VS Code 中安装生成的 VSIX。把变更合入 `main` 后，在受信任的 `main` 提交上建立并推送该扩展的标签。

## GitHub Actions

在 `main` 手动运行 **Release one extension**，输入已推送的标签并选择一个目标。工作流验证标签指向 `main` 历史，执行目标扩展的检查与真实宿主测试，然后打包并保存带 SHA-256 校验文件的构建产物。

| 目标 | GitHub 环境 | 凭据 |
| --- | --- | --- |
| `github` | `github-release` | 工作流的 `GITHUB_TOKEN` |
| `marketplace` | `marketplace` | 环境 secret `VSCE_PAT` |
| `open-vsx` | `open-vsx` | 环境 secret `OVSX_PAT` |

配置好发布环境和审批后，分别运行所需目标。某个渠道失败时，先核查该渠道的版本状态，再仅重试该渠道。GitHub Release 已存在但附件缺失时，可下载该次工作流的产物，核验 SHA-256 后补传缺失的附件。已被扩展市场接受的版本，应通过后续新版本修复。

新 GitHub 仓库启用后，可把扩展清单的 `repository.url` 改为 Monorepo 地址，并用 `repository.directory` 指向对应扩展目录，使 Marketplace 入口指向新源码。推送 `main` 会带上两个原仓的提交历史。需要在新远端查看历史标签时，可单独推送 `refs/tags/archive/*`。历史发布可以继续从原 GitHub 仓库查阅。
