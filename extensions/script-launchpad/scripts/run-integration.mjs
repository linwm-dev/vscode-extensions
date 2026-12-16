import { runTests } from '@vscode/test-electron';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

const root = resolve(import.meta.dirname, '..');
const profile = await mkdtemp(join(tmpdir(), 'script-launchpad-'));
const workspace = join(profile, '示例项目');
const userData = join(profile, 'user-data');
const extensionPath = process.env.SCRIPT_LAUNCHPAD_EXTENSION_PATH ?? root;
const testPath = join(root, 'out', 'test', 'integration', 'index.js');

try {
  await cp(join(root, 'fixtures', 'demo'), workspace, { recursive: true });
  const settingsDir = join(workspace, '.vscode');
  await mkdir(settingsDir);
  await writeFile(join(settingsDir, 'settings.json'), JSON.stringify({
    'scriptLaunchpad.skipEnvPickWhenRemembered': true,
  }));
  await runTests({
    version: process.env.VSCODE_TEST_VERSION ?? '1.85.0',
    vscodeExecutablePath: process.env.VSCODE_PATH,
    extensionDevelopmentPath: extensionPath,
    extensionTestsPath: testPath,
    launchArgs: [
      workspace,
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      '--disable-telemetry',
      '--disable-gpu',
      '--user-data-dir=' + userData,
      '--extensions-dir=' + join(profile, 'extensions'),
    ],
    extensionTestsEnv: {
      SCRIPT_LAUNCHPAD_FIXTURE_DIR: workspace,
    },
  });

  const checks = JSON.parse(await readFile(join(workspace, 'passed-checks.json'), 'utf8'));
  for (const check of checks) console.log('PASS ' + check);

  const { address } = JSON.parse(await readFile(join(workspace, 'service.json'), 'utf8'));
  const response = await globalThis.fetch(address, {
    signal: globalThis.AbortSignal.timeout(1500),
  }).catch(() => undefined);
  if (response) throw new Error('脚本在关闭扩展宿主后仍占用端口。');
  console.log('PASS stopped the service on normal Extension Host shutdown');
} finally {
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
