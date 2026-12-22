import * as assert from 'assert';
import * as vscode from 'vscode';
import { parseKeyMap } from '../adapters/locale/keyMap';
import { I18nIndex } from '../core/I18nIndex';
import { KeyMapping } from '../core/types';

const TS = vscode.Uri.file('/x/keys.ts');

function toPairs(mappings: KeyMapping[] | undefined): Record<string, string> | undefined {
  return mappings && Object.fromEntries(mappings.map((m) => [m.key, m.sourceKey]));
}

describe('key 映射表解析', () => {
  it('嵌套对象的路径为代码中的 key，同名 key 的位置各自准确', () => {
    const source = [
      "/* confirm: 'in_comment' */",
      'export const KEYS = {',
      "  a: { confirm: 'a_confirm' },",
      '  b: {',
      "    confirm: 'b_confirm', // confirm: 'x'",
      "    'quoted-key': `template`,",
      '  },',
      '} as const satisfies Manifest;',
    ].join('\r\n');
    const mappings = parseKeyMap(TS, source, '.')!;
    assert.deepStrictEqual(toPairs(mappings), {
      'a.confirm': 'a_confirm',
      'b.confirm': 'b_confirm',
      'b.quoted-key': 'template',
    });
    const { range } = mappings[1];
    assert.deepStrictEqual(
      [range.start.line, range.start.character, range.end.line, range.end.character],
      [4, 4, 4, 24],
    );
  });

  it('无法静态确定的值只跳过自己', () => {
    const source = `export default {
      ...shared,
      [computed]: 'x',
      call: getKey('a', { b: 'c' }),
      concat: 'prefix_' + name,
      template: \`a_\${name}\`,
      shorthand,
      method() { return { inner: 'x' }; },
      typed: 'typed_key' as const,
      escaped: 'it\\'s',
      nested: { ok: 'ok_key' } as Group,
      last: 'last_key'
    }`;
    assert.deepStrictEqual(toPairs(parseKeyMap(TS, source, '.')), {
      typed: 'typed_key',
      escaped: "it's",
      'nested.ok': 'ok_key',
      last: 'last_key',
    });
  });

  it('只读取独占一行的项在行尾的备注', () => {
    const source = [
      'export const KEYS = {',
      '  // 分组说明',
      "  comma: 'a', // 有逗号  ",
      "  typed: 'b' as const, //无空格",
      '  wrapped:',
      "    'c', // 折行 // 含双斜杠",
      "  url: 'https://x', // 值里有 //",
      "  none: 'd',",
      "  empty: 'e', //",
      "  block: 'f', /* 块注释 */",
      "  left: 'g', right: 'h', // 分不清属于谁",
      "  group: { inner: 'i' }, // 说的是分组",
      "  last: 'j' // 没有逗号",
      '};',
    ];
    for (const eol of ['\n', '\r\n']) {
      const mappings = parseKeyMap(TS, source.join(eol), '.')!;
      assert.strictEqual(mappings.length, 11);
      assert.deepStrictEqual(
        Object.fromEntries(mappings.filter((m) => m.comment).map((m) => [m.key, m.comment])),
        {
          comma: '有逗号',
          typed: '无空格',
          wrapped: '折行 // 含双斜杠',
          url: '值里有 //',
          last: '没有逗号',
        },
      );
    }
  });

  it('支持 JSON 与自定义分隔符；括号未配平或没有对象时返回 undefined', () => {
    const json = vscode.Uri.file('/x/keys.json');
    assert.deepStrictEqual(toPairs(parseKeyMap(json, '{ "a": { "b": "c" } }', '/')), { 'a/b': 'c' });
    assert.strictEqual(parseKeyMap(TS, "export const K = { a: { b: 'c' }", '.'), undefined);
    assert.strictEqual(parseKeyMap(TS, 'export const K = 1;', '.'), undefined);
    assert.deepStrictEqual(parseKeyMap(TS, 'export const K = {};', '.'), []);
  });
});

describe('I18nIndex 备注兜底', () => {
  const range = new vscode.Range(0, 0, 0, 0);
  const createIndex = (commentFallback: boolean): I18nIndex => {
    const index = new I18nIndex();
    index.setOptions({ keyPrefixes: [], exactOnly: true, commentFallback });
    index.setRegisteredKeys([
      { key: 'a.done', sourceKey: 'done', uri: TS, range, comment: '旧备注：完成' },
      { key: 'a.todo', sourceKey: 'todo', uri: TS, range, comment: '未完成' },
      { key: 'a.plain', sourceKey: 'plain', uri: TS, range },
    ]);
    return index;
  };

  it('只在没有任何译文时使用备注，反查同样如此且不受语种限制', () => {
    const index = createIndex(true);
    assert.deepStrictEqual(index.findKeysByTranslation('完成'), ['a.done', 'a.todo']);
    assert.strictEqual(index.hasFallbackComments(), true);

    index.replaceFile(TS, [{ key: 'a.done', locale: 'zh-CN', value: '已处理', uri: TS }]);
    assert.strictEqual(index.getFallbackComment('a.done'), undefined);
    assert.strictEqual(index.getFallbackComment('a.todo'), '未完成');
    assert.strictEqual(index.getFallbackComment('a.plain'), undefined);
    assert.deepStrictEqual(index.findKeysByTranslation('完成', 'zh-CN'), ['a.todo']);
    assert.deepStrictEqual(index.getLocales(), ['zh-CN'], '备注不算一个语种');
  });

  it('关闭后完全不使用备注', () => {
    const index = createIndex(false);
    assert.strictEqual(index.getFallbackComment('a.todo'), undefined);
    assert.strictEqual(index.hasFallbackComments(), false);
    assert.deepStrictEqual(index.findKeysByTranslation('完成'), []);
  });
});

describe('I18nIndex 只按原样匹配', () => {
  it('写错的 key 不会通过末段、前缀或拆分命中其它 key', () => {
    const index = new I18nIndex();
    const entry = { key: 'common.confirm', locale: 'en', value: 'Confirm', uri: TS };
    index.replaceFile(TS, [entry]);
    assert.strictEqual(index.resolveKey('comon.confirm'), 'common.confirm');

    index.setOptions({ keyPrefixes: ['+'], exactOnly: true });
    assert.strictEqual(index.resolveKey('common.confirm'), 'common.confirm');
    for (const wrong of ['comon.confirm', 'confirm', '+common.confirm', 'common/confirm']) {
      assert.strictEqual(index.resolveKeyParts(wrong), undefined, wrong);
    }
    assert.strictEqual(index.resolveKeyParts('common.confirm confirm'), undefined);
  });
});
