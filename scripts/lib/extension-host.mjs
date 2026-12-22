import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { retry } from './retry.mjs';
import { minimumVSCodeVersion, readManifest, workspaceRoot } from './workspace.mjs';

/**
 * 返回测试使用的 VS Code 可执行文件。
 *
 * 默认使用清单声明的支持下限，`VSCODE_TEST_VERSION` 可换成其他版本，`VSCODE_PATH` 可直接指定本机程序。
 * 所有扩展共用根目录的 `.vscode-test`，同一版本只下载一次。
 */
export const resolveVSCode = async (root) => {
  if (process.env.VSCODE_PATH) return process.env.VSCODE_PATH;
  const version = process.env.VSCODE_TEST_VERSION || minimumVSCodeVersion(await readManifest(root));
  return retry('下载 VS Code ', () =>
    downloadAndUnzipVSCode({ version, cachePath: join(workspaceRoot, '.vscode-test') }),
  );
};

/** 提供一个用完即删的临时目录，存放用户数据和测试副本。 */
export const withTemporaryDirectory = async (prefix, action) => {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await action(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
};

/** 在隔离的扩展宿主中运行 `out/test/integration/index.js`。 */
export const runIntegrationTests = async ({
  root,
  workspace,
  profile,
  extensionPath = root,
  launchArgs = [],
  env = {},
}) =>
  runTests({
    vscodeExecutablePath: await resolveVSCode(root),
    extensionDevelopmentPath: extensionPath,
    extensionTestsPath: join(root, 'out', 'test', 'integration', 'index.js'),
    launchArgs: [
      workspace,
      '--disable-gpu',
      '--disable-telemetry',
      `--user-data-dir=${join(profile, 'user-data')}`,
      `--extensions-dir=${join(profile, 'extensions')}`,
      ...launchArgs,
    ],
    extensionTestsEnv: env,
  });
