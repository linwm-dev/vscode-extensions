// 在扩展目录中运行，默认输出到根目录的 artifacts/，可用 --out 指定文件。
import { createVSIX } from '@vscode/vsce';
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { artifactsDirectory, readManifest, vsixName } from './lib/workspace.mjs';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const root = process.cwd();
const { name, version } = await readManifest(root);
const packagePath = resolve(values.out ?? join(artifactsDirectory, vsixName(name, version)));

await mkdir(dirname(packagePath), { recursive: true });
// 运行时依赖已由 esbuild 打进 dist，不需要收集 node_modules。
await createVSIX({ cwd: root, packagePath, dependencies: false });
