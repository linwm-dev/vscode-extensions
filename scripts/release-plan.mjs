// 校验发布标签与扩展清单、变更日志一致，并为工作流生成发布说明。
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { releaseNotes } from './lib/changelog.mjs';
import { parseTag } from './lib/release.mjs';
import { extensionRoot, readManifest, vsixName } from './lib/workspace.mjs';

const tag = process.argv[2];
const { name, version } = parseTag(tag);
const root = extensionRoot(name);
const manifest = await readManifest(root);

if (manifest.name !== name || manifest.version !== version) {
  throw new Error('标签必须与扩展清单中的 name 和 version 一致。');
}

const notes = releaseNotes(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), version);
if (!notes) throw new Error('请在 CHANGELOG.md 中写入此版本对应的发布说明。');

const vsix = vsixName(name, version);
const title = `${manifest.displayName} ${version}`;
const releaseDirectory = process.env.RELEASE_DIRECTORY;

if (releaseDirectory) {
  await mkdir(releaseDirectory, { recursive: true });
  await writeFile(join(releaseDirectory, 'release-notes.md'), `${notes}\n`);
}

if (process.env.GITHUB_OUTPUT) {
  // 扩展名和版本受标签格式约束，标题去掉换行后也只占一行，可以安全写入。
  const outputs = { extension: name, vsix, title: title.replaceAll(/[\r\n]+/g, ' ') };
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`);
  await appendFile(process.env.GITHUB_OUTPUT, lines.join(''));
}

console.log(JSON.stringify({ tag, title, extension: name, vsix }, null, 2));
