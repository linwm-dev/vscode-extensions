import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const workspaceRoot = resolve(import.meta.dirname, '..', '..');
export const artifactsDirectory = join(workspaceRoot, 'artifacts');
export const repositoryUrl = 'https://github.com/linwm-dev/vscode-extensions';

/** 目录名就是扩展标识，发布标签也由它组成，因此只接受小写短横线命名。 */
const extensionNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const extensionRoot = (name) => {
  if (!extensionNamePattern.test(name)) throw new Error(`扩展名不合法：${name}`);
  return join(workspaceRoot, 'extensions', name);
};

export const readManifest = async (root) =>
  JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

export const listExtensions = async () => {
  const entries = await readdir(join(workspaceRoot, 'extensions'), { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(join(workspaceRoot, 'extensions', entry.name, 'package.json')),
    )
    .map((entry) => entry.name)
    .sort();
};

/** 从 `^1.85.0` 这样的声明取出支持下限，测试默认就在这个版本中运行。 */
export const minimumVSCodeVersion = (manifest) => {
  const match = /^\^(\d+\.\d+\.\d+)$/.exec(manifest.engines?.vscode ?? '');
  if (!match) throw new Error(`${manifest.name} 的 engines.vscode 必须写成 ^x.y.z。`);
  return match[1];
};

export const vsixName = (name, version) => `${name}-${version}.vsix`;
