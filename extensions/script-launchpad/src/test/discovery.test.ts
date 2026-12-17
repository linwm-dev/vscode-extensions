import { deepStrictEqual, equal, match } from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { findIcon, scanFolder, selectScripts } from '../discovery';

const workspace = async (context: TestContext, files: Record<string, unknown>) => {
  const root = await mkdtemp(join(tmpdir(), 'launcher-discovery-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return { path: root, name: '示例工作区' };
};

const app = { scripts: { dev: 'node server.js', 'dev:test': 'node server.js', build: 'node build.js' } };
const settings = { exclude: [], scripts: {} };

test('discovers a root script and uses explicit manager metadata before locks', async (context) => {
  const folder = await workspace(context, {
    'package.json': { ...app, name: 'demo', packageManager: 'yarn@4.0.0' },
    'pnpm-lock.yaml': '',
    'node_modules/hidden/package.json': app,
    'unrelated/package.json': app,
  });
  const { services, warnings } = await scanFolder(folder, settings);
  equal(services.length, 1);
  equal(services[0].manager, 'yarn');
  equal(services[0].groupName, folder.name);
  equal(services[0].relativePath, '.');
  deepStrictEqual(services[0].scripts.map(({ environment }) => environment), ['dev', 'build', 'test']);
  deepStrictEqual(warnings, []);
});

test('honors pnpm workspace globs, negative patterns, and package overrides', async (context) => {
  const folder = await workspace(context, {
    'package.json': { packageManager: 'pnpm@12.15.0' },
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - '!apps/legacy'\n  - 'packages/{public,private}'\n",
    'apps/legacy/package.json': app,
    'apps/main/package.json': { ...app, name: 'app-main' },
    'apps/second/package.json': { ...app, name: 'app-second', packageManager: 'npm@11.0.0' },
    'packages/public/package.json': { name: 'public-lib', scripts: { dev: 'node scripts.js' } },
    'packages/private/package.json': { name: 'private-lib', scripts: { build: 'node build.js' } },
    'node_modules/demo/package.json': app,
    'other/package.json': app,
  });
  const { services } = await scanFolder(folder, {
    exclude: ['public-lib'],
    scripts: { 'apps/main': ['dev:test'], 'app-main': ['build'] },
  });
  deepStrictEqual(services.map(({ name, manager, scripts }) => [name, manager, scripts.map(({ name }) => name)]), [
    ['app-main', 'pnpm', ['dev:test']],
    ['app-second', 'npm', ['dev', 'build', 'dev:test']],
    ['private-lib', 'pnpm', ['build']],
  ]);
});

test('reads package.json workspaces and keeps valid apps when a sibling manifest is malformed', async (context) => {
  const folder = await workspace(context, {
    'package.json': { workspaces: { packages: ['modules/*'] } },
    'bun.lock': '',
    'modules/ready/package.json': app,
    'modules/broken/package.json': '{...',
  });
  const { services, warnings } = await scanFolder(folder, settings);
  equal(services.length, 1);
  equal(services[0].manager, 'bun');
  match(warnings[0], /modules\/broken/);
});

test('accepts only present script names that can be passed as literal arguments', () => {
  const scripts = { ...app.scripts, 'dev:& calculate': 'echo test', 'dev:blank': {} };
  deepStrictEqual(selectScripts(scripts).map(({ name }) => name), ['dev', 'build', 'dev:test']);
  deepStrictEqual(selectScripts(scripts, ['missing', 'build', 'build']).map(({ name }) => name), ['build']);
  deepStrictEqual(selectScripts(scripts, []), []);
  deepStrictEqual(selectScripts({ 'dev:preview': 'vite preview' }), [
    { name: 'dev:preview', environment: 'preview', command: 'vite preview' },
  ]);
});

test('finds a package favicon by preference and skips empty or missing files', async (context) => {
  const folder = await workspace(context, {
    'public/favicon.svg': '',
    'public/favicon.ico': 'ico',
    'favicon.png': 'png',
  });
  equal(await findIcon(folder.path), join(await realpath(folder.path), 'public', 'favicon.ico'));
  const bare = await workspace(context, { 'package.json': app });
  equal(await findIcon(bare.path), undefined);
});
