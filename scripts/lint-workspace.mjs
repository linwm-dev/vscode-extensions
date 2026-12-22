// 检查各扩展是否遵守工作区约定，避免清单、链接和脚本在各扩展之间逐渐不一致。
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { lintExtension } from './lib/conventions.mjs';
import { extensionRoot, listExtensions, readManifest, workspaceRoot } from './lib/workspace.mjs';

const workspaceReadme = await readFile(join(workspaceRoot, 'README.md'), 'utf8');
const names = await listExtensions();
let failures = 0;

for (const name of names) {
  const root = extensionRoot(name);
  const changelogPath = join(root, 'CHANGELOG.md');
  const problems = lintExtension({
    directory: name,
    manifest: await readManifest(root),
    changelog: existsSync(changelogPath) ? await readFile(changelogPath, 'utf8') : '',
    workspaceReadme,
    hasFile: (path) => existsSync(join(root, path)),
  });
  for (const problem of problems) console.error(`extensions/${name}: ${problem}`);
  failures += problems.length;
}

if (failures > 0) {
  console.error(`\n工作区规范检查发现 ${failures} 个问题。`);
  process.exitCode = 1;
} else {
  console.log(`工作区规范检查通过（${names.length} 个扩展）。`);
}
