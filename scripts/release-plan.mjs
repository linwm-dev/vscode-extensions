import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import process from 'node:process';

const versionPart = '(?:0|[1-9][0-9]*)';
const versionPattern = [versionPart, versionPart, versionPart].join('\\.');
const tagPattern = new RegExp('^([a-z0-9]+(?:-[a-z0-9]+)*)-v(' + versionPattern + ')$');
const tag = process.argv[2];
const match = tagPattern.exec(tag ?? '');

if (!match) {
  throw new Error('请使用 <扩展名>-v<版本> 标签，例如 symbolgo-v1.0.2。');
}

const [, extension, version] = match;
const extensionRoot = resolve(import.meta.dirname, '..', 'extensions', extension);
const manifest = JSON.parse(await readFile(join(extensionRoot, 'package.json'), 'utf8'));

if (manifest.name !== extension || manifest.version !== version) {
  throw new Error('标签必须与扩展清单中的 name 和 version 一致。');
}

const changelog = await readFile(join(extensionRoot, 'CHANGELOG.md'), 'utf8');
const headings = [...changelog.matchAll(/^##[ \t]+(?:\[([^\]\r\n]+)\]|([^\s]+))[^\r\n]*/gm)];
const headingIndex = headings.findIndex((heading) => (heading[1] ?? heading[2]) === version);
const heading = headings[headingIndex];
const nextHeading = headings[headingIndex + 1];
const notes = heading
  ? changelog.slice(heading.index + heading[0].length, nextHeading?.index).trim()
  : '';

if (!notes) {
  throw new Error('请在 CHANGELOG.md 中写入此版本对应的发布说明。');
}

const vsix = extension + '-' + version + '.vsix';
const title = manifest.displayName + ' ' + version;
const releaseDirectory = process.env.RELEASE_DIRECTORY;

if (releaseDirectory) {
  await mkdir(releaseDirectory, { recursive: true });
  await writeFile(join(releaseDirectory, 'release-notes.md'), notes + '\n');
}

if (process.env.GITHUB_OUTPUT) {
  // These values are constrained by the tag regex and safe as single-line outputs.
  await appendFile(process.env.GITHUB_OUTPUT, 'extension=' + extension + '\nvsix=' + vsix + '\n');
}

console.log(JSON.stringify({ tag, title, extension, vsix }, null, 2));
