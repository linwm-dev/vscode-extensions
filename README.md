# VS Code Extensions

VS Code 扩展工作区。根目录管理开发工具和依赖锁文件，各扩展独立测试、打包和发布。

| 扩展 | 标识 | 用途 |
| --- | --- | --- |
| [I18nTrace](extensions/i18n-trace/README.md) | `linwm.i18n-trace` | 在源码中显示 i18n 译文并按译文反查 |
| [SymbolGo](extensions/symbolgo/README.md) | `linwm.symbolgo` | JS、TS、Vue 和样式符号增强跳转 |
| [ScriptGo](extensions/scriptgo/README.md) | `linwm.scriptgo` | 发现并管理本地工作区的项目脚本 |

## 本地开发

开发机与 CI 使用 [.node-version](.node-version) 和 [package.json](package.json) 所指定的 Node.js 与 pnpm。扩展宿主按各自清单中的 `engines.vscode` 使用 VS Code 自带的运行时，当前构建目标是 Node.js 18。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test:integration
```

| 命令 | 作用 |
| --- | --- |
| `pnpm check` | 提交前检查：工作区规范、格式、ESLint、类型检查和可在 Node.js 中运行的单测 |
| `pnpm test:integration` | 在隔离的 VS Code 中运行集成测试 |
| `pnpm package` | 打包全部扩展，VSIX 输出到 `artifacts/` |
| `pnpm release` | 一键发布单个扩展，见[发布流程](docs/release.md) |
| `pnpm format`、`pnpm lint:fix` | 自动修复格式和 ESLint 问题 |
| `pnpm clean` | 删除各扩展的 `dist` 和 `out` |

- 只操作一个扩展时加 `--filter`，例如 `pnpm --filter i18n-trace watch`、`pnpm --filter symbolgo package`。
- 集成测试默认使用清单 `engines.vscode` 声明的支持下限，下载的 VS Code 由所有扩展共用，存放在根目录 `.vscode-test/`。将 `VSCODE_TEST_VERSION` 设为 `stable` 可覆盖最新稳定版，`VSCODE_PATH` 可指定本机已安装的程序。Linux 无桌面时用 `xvfb-run -a pnpm test:integration`。
- 打开仓库根目录，按 `F5` 可选择 I18nTrace 单项目、多根工作区、SymbolGo 或 ScriptGo 的调试入口。
- Prettier 只处理工程配置和脚本，业务源码、测试样例和文档不参与自动格式化，范围见 [.prettierignore](.prettierignore)。

## 目录

```text
extensions/<name>/   各扩展的源码、清单、文档和测试
scripts/             构建、打包、规范检查和发布脚本，lib/ 为共用模块，test/ 为脚本自身的测试
docs/release.md      发布流程
artifacts/           本地打包结果，不提交
```

## 接入新项目

1. 将扩展放在 `extensions/<name>/`，目录名与扩展清单中的 `name` 一致，并在上方列表中登记。每个扩展提供独立的 `package.json`、`README.md`、`CHANGELOG.md`、`LICENSE`、`tsconfig.json` 和 `src/extension.ts`。
2. `package.json` 的 `scripts`、`repository`、`homepage` 和 `bugs` 参照现有扩展填写。运行时依赖会打进 `dist/extension.js`，一律放在 `devDependencies`。在 `files` 中列出运行产物、实际使用的资源、许可证和变更日志，并给 `@types/vscode` 填写与支持下限对应的实际版本号，供 VSCE 校验。
3. 提供 `test:integration`，可复用 [scripts/lib/extension-host.mjs](scripts/lib/extension-host.mjs)；有纯 Node.js 单测时提供 `test:unit`。为需要调试的入口补充 `.vscode` 配置。跨扩展复用的工作区包放在 `packages/<name>/`，通过 `workspace:*` 声明依赖。
4. 从根目录更新唯一的 `pnpm-lock.yaml`，运行 `pnpm check`。`pnpm lint:workspace` 会逐项检查以上约定并指出不一致的地方。

迁入前的源码、提交和历史标签仍可追溯。例如 `git log archive/i18n-trace/v2.1.2 -- src/extension.ts` 可查看 I18nTrace 原目录下的文件历史。
