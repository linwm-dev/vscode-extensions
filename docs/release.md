# 单扩展发布

每个扩展独立递增版本，发布标签使用 `<name>-v<version>`，例如 `symbolgo-v1.0.2`。推送标签后，[release.yml](../.github/workflows/release.yml) 会检查、打包，并发布到 GitHub Release 和 VS Code Marketplace。

## 一键发布

1. 开发时把面向用户的变更写在扩展 `CHANGELOG.md` 顶部的 `## 未发布` 小节，随代码合入 `main`。
2. 在最新且干净的 `main` 上运行：

   ```sh
   pnpm release                      # 交互选择扩展和版本
   pnpm release symbolgo patch       # 直接指定，版本可用 patch、minor、major 或 x.y.z
   pnpm release symbolgo patch --dry-run
   ```

确认一次后，脚本依次完成：

1. 确认分支、工作区、远端状态和标签没有冲突。
2. 把 `## 未发布` 改为新版本号，同步更新 `package.json`。
3. 运行 `pnpm check`、该扩展的集成测试和打包。失败时恢复这两个文件，不产生提交。
4. 提交、打标签，并将 `main` 与标签一次性推送。
5. 跟踪发布工作流，等待 Marketplace 显示新版本。市场自动验证通常需要几分钟到十几分钟。

如果版本号和对应的变更日志已随功能一起提交，不带版本参数运行 `pnpm release <扩展>` 即可直接发布当前版本。

其他选项见 `pnpm release --help`。跟踪结果需要已登录的 [GitHub CLI](https://cli.github.com/)；加 `--no-wait` 可推送后立即结束，此时不需要它。

## 失败重试

```sh
pnpm release --retry symbolgo-v1.0.3
pnpm release --retry symbolgo-v1.0.3 --target marketplace
```

各渠道互不影响，已发布的版本会跳过，不会覆盖。也可以在 GitHub 的 Actions 页面手动运行 **Release one extension**。工作流会保存带 SHA-256 校验文件的 VSIX，必要时可从运行页面或 GitHub Release 下载后，到[市场管理页](https://marketplace.visualstudio.com/manage/publishers/linwm)手动上传。

标签一旦推送就不再移动。已被市场接受的版本如有问题，通过新版本修复。

## 渠道配置

| 目标 | GitHub 环境 | 凭据 |
| --- | --- | --- |
| `github` | `github-release` | 工作流自带的 `GITHUB_TOKEN` |
| `marketplace` | `marketplace` | Trusted Publishing，不保存令牌 |
| `open-vsx` | `open-vsx` | Trusted Publishing，不保存令牌；只能通过 `--retry <标签> --target open-vsx` 发布 |

Marketplace 首次使用前，在发布者管理页的 **Trusted Publishing** 中创建一条策略，之后对所有扩展生效：

| 字段 | 值 |
| --- | --- |
| Provider | GitHub Actions |
| Repository owner | `linwm-dev` |
| Repository | `vscode-extensions` |
| Workflow | `release.yml` |
| Environment | `marketplace` |

Open VSX 需要先创建命名空间，再在其 [Trusted Publishers](https://open-vsx.org/user-settings/trusted-publishers) 页面登记同一仓库、工作流和 `open-vsx` 环境。

工作流文件名或环境名改动后，要同步更新上述策略。

## 历史标签

导入前的历史标签位于 `archive/<name>/`，不会触发发布。需要在新远端查看时，可单独推送 `refs/tags/archive/*`。
