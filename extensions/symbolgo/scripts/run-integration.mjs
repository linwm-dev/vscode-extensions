import { runTests } from '@vscode/test-electron';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

const root = resolve(import.meta.dirname, '..');
const profile = await mkdtemp(join(tmpdir(), 'symbolgo-test-'));
const workspace = process.env.SYMBOLGO_TEST_WORKSPACE ?? join(root, 'fixtures', 'demo');

try {
  await runTests({
    version: process.env.VSCODE_TEST_VERSION ?? '1.85.0',
    vscodeExecutablePath: process.env.VSCODE_PATH,
    extensionDevelopmentPath: root,
    extensionTestsPath: join(root, 'out', 'test', 'integration', 'index.js'),
    launchArgs: [
      workspace,
      `--user-data-dir=${join(profile, 'user-data')}`,
      `--extensions-dir=${join(profile, 'extensions')}`,
      // Disable the built-in provider so these cases only measure SymbolGo.
      '--disable-extension=vscode.typescript-language-features',
    ],
    extensionTestsEnv: {
      SYMBOLGO_TEST_REPORT: process.env.SYMBOLGO_TEST_REPORT ?? join(profile, 'integration-report.txt'),
    },
  });
} finally {
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
