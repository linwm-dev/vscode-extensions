# Local Dev Launcher

在 VS Code 活动栏的「本地服务」视图中管理开发服务。打开已信任的本地工作区后，扩展按文件夹分组，发现各应用的 `dev` 和 `dev:*` 脚本。运行脚本前请按项目自己的说明安装依赖和准备 Node.js。

- 点击应用行的启动按钮。多个环境可选时，上次启动使用的脚本排在首位。单个环境直接启动。
- 服务的输出显示在独立终端。服务输出 `Local: http://…` 或 `Local: https://…` 后，可从视图打开或复制实际地址。没有该格式的日志时，持续运行的进程会显示「地址未识别」。
- 可从视图停止、重启或停止全部服务，也可以关闭对应终端停止服务。异常退出后仍可查看终端里的日志。

## 发现规则

支持单目录、多根工作区，以及由 `pnpm-workspace.yaml` 或根 `package.json` 的 `workspaces` 声明的 Monorepo。共享包也可以提供启动脚本，视图按实际发现的脚本决定是否显示。

包管理器优先使用应用的 `packageManager` 或锁文件，然后使用工作区根目录的选择。没有声明时，pnpm 工作区使用 pnpm，普通项目使用 npm。支持 npm、pnpm、Yarn 和 Bun，命令需位于编辑器进程可访问的 `PATH` 中。应用使用自己的目录和已有脚本启动，环境名称来自脚本名，如 `dev:preview` 对应 `preview`。扩展宿主的 Node 版本与项目启动脚本所用的 Node 版本彼此独立。

## 可选配置

在工作区或文件夹设置中按需配置。普通目录使用默认值即可。

| 设置 | 用途 |
| --- | --- |
| `devLauncher.exclude` | 按包名或相对目录隐藏应用。用 `.` 表示根包。 |
| `devLauncher.scripts` | 按包名或相对目录指定脚本列表。相对目录优先，空数组隐藏对应应用。 |
| `devLauncher.envLabels` | 为环境设置显示名称，例如 `{"preview": "预览"}`。 |
| `devLauncher.skipEnvPickWhenRemembered` | 启动时直接使用上次仍可用的环境。右键「选择环境并启动」可更换环境。默认关闭。 |
| `devLauncher.openBrowserOnReady` | 识别服务地址后由扩展自动打开浏览器。默认关闭。项目脚本仍可按自身配置打开浏览器。 |

例如，某个包把本地服务命名为 `serve`，可以设置 `"devLauncher.scripts": {"apps/site": ["serve"]}`。

## 兼容性

支持 VS Code 1.85 及以上版本的本地桌面工作区。终端用于展示日志和停止服务，Vite 等工具的交互式终端快捷键在这里不可用。正常关闭或重载窗口时会请求停止本窗口启动的服务。编辑器被强制退出或崩溃时，可能要在系统中手动停止残留进程。

在 Monorepo 根目录运行 `pnpm --filter local-dev-launcher package` 生成 VSIX。用「从 VSIX 安装」安装后即可打开「本地服务」视图。
