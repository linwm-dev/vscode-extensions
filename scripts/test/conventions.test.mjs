import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { lintExtension } from '../lib/conventions.mjs';
import { extensionRoot, readManifest, workspaceRoot } from '../lib/workspace.mjs';

const directory = 'symbolgo';
const root = extensionRoot(directory);
const manifest = await readManifest(root);
const valid = {
  directory,
  manifest,
  changelog: await readFile(join(root, 'CHANGELOG.md'), 'utf8'),
  workspaceReadme: await readFile(join(workspaceRoot, 'README.md'), 'utf8'),
  hasFile: () => true,
};
const lintManifest = (changes) =>
  lintExtension({ ...valid, manifest: { ...manifest, ...changes } }).join('\n');

test('符合约定的扩展没有问题，未发布小节不影响版本比对', () => {
  assert.deepEqual(lintExtension(valid), []);
  const changelog = valid.changelog.replace('## ', '## 未发布\n\n- 新变更\n\n## ');
  assert.deepEqual(lintExtension({ ...valid, changelog }), []);
});

test('指出不一致的仓库链接、脚本、版本和依赖归属', () => {
  const oldRepository = { type: 'git', url: 'https://github.com/example/old.git' };
  assert.match(lintManifest({ repository: oldRepository }), /repository/);
  assert.match(lintManifest({ scripts: { ...manifest.scripts, build: 'tsc' } }), /scripts\.build/);
  assert.match(lintManifest({ version: '99.0.0' }), /99\.0\.0/);
  assert.match(lintManifest({ dependencies: { yaml: '2.9.1' } }), /devDependencies/);
  assert.match(lintManifest({ engines: { vscode: '^1.90.0' } }), /@types\/vscode/);
});

test('指出缺少的文件', () => {
  const problems = lintExtension({ ...valid, hasFile: (file) => file !== 'LICENSE' });
  assert.ok(problems.some((problem) => problem.includes('LICENSE')));
});
