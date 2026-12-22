import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import process from 'node:process';
import {
  runIntegrationTests,
  withTemporaryDirectory,
} from '../../../scripts/lib/extension-host.mjs';

const root = resolve(import.meta.dirname, '..');

await withTemporaryDirectory('scriptgo-', async (profile) => {
  const workspace = join(profile, '示例项目');
  await cp(join(root, 'fixtures', 'demo'), workspace, { recursive: true });
  const settingsDir = join(workspace, '.vscode');
  await mkdir(settingsDir);
  await writeFile(
    join(settingsDir, 'settings.json'),
    JSON.stringify({ 'scriptgo.skipEnvPickWhenRemembered': true }),
  );

  await runIntegrationTests({
    root,
    profile,
    workspace,
    extensionPath: process.env.SCRIPTGO_EXTENSION_PATH,
    env: { SCRIPTGO_FIXTURE_DIR: workspace },
  });

  const checks = JSON.parse(await readFile(join(workspace, 'passed-checks.json'), 'utf8'));
  for (const check of checks) console.log('PASS ' + check);

  const { address } = JSON.parse(await readFile(join(workspace, 'service.json'), 'utf8'));
  const response = await fetch(address, { signal: AbortSignal.timeout(1500) }).catch(
    () => undefined,
  );
  if (response) throw new Error('脚本在关闭扩展宿主后仍占用端口。');
  console.log('PASS stopped the service on normal Extension Host shutdown');
});
