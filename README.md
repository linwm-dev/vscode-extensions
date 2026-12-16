# VS Code Extensions

VS Code 扩展工作区。根目录管理开发工具和依赖锁文件，各扩展独立测试、打包和发布。

| 扩展 | 标识 | 用途 |
| --- | --- | --- |
| [I18nTrace](extensions/i18n-trace/README.md) | `linwm.i18n-trace` | 在源码中显示 i18n 译文并按译文反查 |
| [SymbolGo](extensions/symbolgo/README.md) | `linwm.symbolgo` | JS、TS、Vue 和样式符号增强跳转 |
| [Local Dev Launcher](extensions/local-dev-launcher/README.md) | `linwm.local-dev-launcher` | 发现并管理本地工作区的开发服务 |

## 本地开发

开发机与 CI 使用 [.node-version](.node-version) 和 [package.json](package.json) 所指定的 Node.js 与 pnpm。扩展宿主按各自清单中的 `engines.vscode` 使用 VS Code 自带的运行时，当前构建目标是 Node.js 18。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test:integration
pnpm package
```

- `pnpm check` 运行 ESLint、类型检查和可在 Node.js 中运行的单测。
- `pnpm test:integration` 下载并启动隔离的 VS Code Extension Host。默认覆盖支持下限 `1.85.0`。将 `VSCODE_TEST_VERSION` 设为 `stable` 可覆盖最新稳定版。Linux 无桌面时用 `xvfb-run -a pnpm test:integration`。
- 打开仓库根目录，按 `F5` 可选择 I18nTrace 单项目、多根工作区、SymbolGo 或 Local Dev Launcher 的调试入口。
- 用 `pnpm --filter i18n-trace watch` 或 `pnpm --filter symbolgo package` 只操作目标扩展。VSIX 默认输出到对应扩展目录。

## 接入新项目

1. 将扩展放在 `extensions/<name>/`，目录名与扩展清单中的 `name` 一致。每个扩展提供独立的 `package.json`、`CHANGELOG.md`、`LICENSE` 和 `src/extension.ts`。
2. 继承 `tsconfig.base.json`，用根目录的构建脚本输出 `dist/extension.js`。在清单的 `files` 中列出运行产物、实际使用的资源、许可证和变更日志，并给 `@types/vscode` 填写与支持下限对应的实际版本号，供 VSCE 校验。
3. 提供 `build`、`watch`、`typecheck`、`test:integration` 和 `package`，有纯 Node.js 单测时提供 `test:unit`。为需要调试的入口补充 `.vscode` 配置。跨扩展复用的工作区包放在 `packages/<name>/`，通过 `workspace:*` 声明依赖。
4. 从根目录更新唯一的 `pnpm-lock.yaml`，运行上述检查，再按[发布流程](docs/release.md)为扩展单独发版。

迁入前的源码、提交和历史标签仍可追溯。例如 `git log archive/i18n-trace/v2.1.2 -- src/extension.ts` 可查看 I18nTrace 原目录下的文件历史。
