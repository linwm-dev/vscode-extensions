import assert from 'node:assert/strict';
import { test } from 'node:test';
import { promoteUnreleased, releaseNotes } from '../lib/changelog.mjs';
import { nextVersion, parseTag, replaceVersion, suggestBump } from '../lib/release.mjs';
import { minimumVSCodeVersion } from '../lib/workspace.mjs';

test('标签解析保留带短横线的扩展名，并拒绝不规范的版本', () => {
  assert.deepEqual(parseTag('i18n-trace-v2.3.0'), { name: 'i18n-trace', version: '2.3.0' });
  for (const tag of [undefined, 'symbolgo', 'symbolgo-v1.0', 'symbolgo-v01.0.0', 'a/b-v1.0.0']) {
    assert.throws(() => parseTag(tag));
  }
});

test('版本升级支持三种幅度和更高的指定版本', () => {
  assert.equal(nextVersion('1.2.9', 'patch'), '1.2.10');
  assert.equal(nextVersion('1.2.9', 'minor'), '1.3.0');
  assert.equal(nextVersion('1.2.9', 'major'), '2.0.0');
  assert.equal(nextVersion('1.9.0', '1.10.0'), '1.10.0');
  for (const invalid of ['1.2.9', '1.2.8', '2.0', 'latest']) {
    assert.throws(() => nextVersion('1.2.9', invalid));
  }
});

test('按提交类型推断升级幅度', () => {
  assert.equal(suggestBump(['fix(a): x', 'chore: y']), 'patch');
  assert.equal(suggestBump(['fix: x', 'feat(a): y\n\n正文']), 'minor');
  assert.equal(suggestBump(['feat(a)!: x']), 'major');
  assert.equal(suggestBump(['fix: x\n\nBREAKING CHANGE: y']), 'major');
});

test('只替换清单顶层的版本号', () => {
  const manifest =
    '{\r\n  "version": "1.0.0",\r\n  "a": {\r\n    "version": "1.0.0"\r\n  }\r\n}\r\n';
  assert.equal(
    replaceVersion(manifest, '1.0.0', '1.1.0'),
    manifest.replace('"version": "1.0.0"', '"version": "1.1.0"'),
  );
  assert.throws(() => replaceVersion(manifest, '9.9.9', '10.0.0'));
});

test('读取发布说明时兼容两种标题和 CRLF', () => {
  const changelog = '# 日志\r\n\r\n## [1.1.0] - 2026\r\n\r\n- 甲\r\n- 乙\r\n\r\n## 1.0.0\r\n';
  assert.equal(releaseNotes(changelog, '1.1.0'), '- 甲\n- 乙');
  assert.equal(releaseNotes(changelog, '1.0.0'), '');
  assert.equal(releaseNotes(changelog, '1.1'), '');
});

test('未发布小节改名为新版本，缺失或为空时报错', () => {
  const changelog = '# 日志\n\n## 未发布\n\n- 甲\n\n## 1.0.0\n\n- 乙\n';
  assert.equal(
    promoteUnreleased(changelog, '1.1.0'),
    '# 日志\n\n## 1.1.0\n\n- 甲\n\n## 1.0.0\n\n- 乙\n',
  );
  assert.throws(() => promoteUnreleased(changelog, '1.0.0'), /已经有/);
  assert.throws(() => promoteUnreleased('## 未发布\n\n## 1.0.0\n\n- 乙\n', '1.1.0'));
  assert.throws(() => promoteUnreleased('## 1.0.0\n\n- 乙\n', '1.1.0'));
});

test('测试版本取自清单声明的支持下限', () => {
  assert.equal(minimumVSCodeVersion({ engines: { vscode: '^1.85.0' } }), '1.85.0');
  assert.throws(() => minimumVSCodeVersion({ name: 'demo', engines: { vscode: '*' } }));
});
