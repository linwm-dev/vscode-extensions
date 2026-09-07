import assert from 'node:assert/strict';
import test from 'node:test';

// 必须最先引入：它会把 require('vscode') 换成内存桩
import {
  StubTextDocument,
  resetWorkspace,
  setConfig,
  setWorkspaceFolders,
  writeFile
} from './harness.js';

import { analyzeSource } from '../core/analyzer.js';
import { readConfig } from '../core/config.js';
import { DocumentCache } from '../core/documentCache.js';
import { Logger } from '../core/logger.js';
import { PathResolver } from '../core/pathResolver.js';
import { SymbolIndex } from '../core/symbolIndex.js';
import { SymbolResolver } from '../resolvers/symbolResolver.js';
import type { SymbolGoConfig } from '../core/config.js';
import type * as vscodeTypes from 'vscode';
import * as vscode from 'vscode';

const ROOT = 'file:///w';

interface Fixture {
  resolver: SymbolResolver;
  index: SymbolIndex;
  config: SymbolGoConfig;
}

/** 用一组内存文件搭出可跳转的工作区，并把样式文件全部索引好。 */
async function setup(
  fileMap: Record<string, string>,
  overrides: Record<string, unknown> = {}
): Promise<Fixture> {
  resetWorkspace();
  setConfig(overrides);
  setWorkspaceFolders([ROOT]);
  for (const [path, content] of Object.entries(fileMap)) {
    writeFile(`${ROOT}${path}`, content);
  }

  const config = readConfig();
  const logger = new Logger();
  const paths = new PathResolver(logger);
  await paths.reloadAliases(config);
  const index = new SymbolIndex();

  for (const [path, content] of Object.entries(fileMap)) {
    const uri = `${ROOT}${path}`;
    const analysis = analyzeSource(path, content);
    index.setFile(uri, analysis.symbols);
    const stem = path.split('/').pop() ?? '';
    if (/\.(vue|tsx|jsx)$/.test(stem)) {
      index.setComponent(uri, stem.replace(/\.\w+$/, ''));
    }
  }

  const docs = new DocumentCache(paths);
  const resolver = new SymbolResolver(index, docs, paths, logger, () => config);
  return { resolver, index, config };
}

/** 测试里把内存文档当成 vscode.TextDocument 使用，额外提供按文本定位光标的 positionOf。 */
type TestDocument = vscodeTypes.TextDocument & {
  positionOf(needle: string, delta?: number): vscodeTypes.Position;
};

function doc(path: string, content: string): TestDocument {
  return new StubTextDocument(`${ROOT}${path}`, content) as unknown as TestDocument;
}

test('Vue 模板中的 class 跳转到同文件 style 块的嵌套定义', async () => {
  const vue = [
    '<template>',
    '  <div class="user-card">',
    '    <h3 class="user-card__title">标题</h3>',
    '  </div>',
    '</template>',
    '',
    '<style lang="scss" scoped>',
    '.user-card {',
    '  &__title { color: red; }',
    '}',
    '</style>'
  ].join('\n');

  const { resolver } = await setup({ '/src/UserCard.vue': vue });
  const document = doc('/src/UserCard.vue', vue);

  const result = await resolver.resolve(document, document.positionOf('user-card__title', 3));
  assert.ok(result, '应当解析出定义');
  assert.equal(result.targets.length, 1);
  assert.equal(result.targets[0].uri.toString(), `${ROOT}/src/UserCard.vue`);
  // 定义位于 style 块中 `&__title` 那一行
  assert.equal(result.targets[0].range.start.line, 8);
});

test('Vue 模板中的 class 跳转到 import 进来的 SCSS 文件', async () => {
  const vue = [
    '<template><div class="panel__header"></div></template>',
    '<style lang="scss">',
    '@import "./panel.scss";',
    '</style>'
  ].join('\n');
  const scss = ['.panel {', '  &__header { color: blue; }', '}'].join('\n');

  const { resolver } = await setup({ '/src/Panel.vue': vue, '/src/panel.scss': scss });
  const document = doc('/src/Panel.vue', vue);

  const result = await resolver.resolve(document, document.positionOf('panel__header', 2));
  assert.ok(result);
  assert.equal(result.targets[0].uri.toString(), `${ROOT}/src/panel.scss`);
  assert.equal(result.targets[0].range.start.line, 1);
});

test('别名路径与 Less 变量跳转', async () => {
  const less = ['@primary: #06f;', '.btn { color: @primary; }'].join('\n');
  const { resolver } = await setup(
    { '/src/theme/vars.less': less },
    { alias: { '@': 'src' } }
  );
  const document = doc('/src/theme/vars.less', less);

  const result = await resolver.resolve(document, document.positionOf('color: @primary', 10));
  assert.ok(result);
  assert.equal(result.targets[0].range.start.line, 0);
});

test('SCSS @use 路径跳转到 partial 文件', async () => {
  const main = '@use "@/styles/variables";\n.a { color: red; }\n';
  const { resolver } = await setup(
    { '/src/main.scss': main, '/src/styles/_variables.scss': '$primary: #06f;\n' },
    { alias: { '@': 'src' } }
  );
  const document = doc('/src/main.scss', main);

  const result = await resolver.resolve(document, document.positionOf('@/styles/variables', 4));
  assert.ok(result);
  assert.equal(result.targets[0].uri.toString(), `${ROOT}/src/styles/_variables.scss`);
});

test('JSX 的 CSS Modules 成员只在对应模块中查找', async () => {
  const tsx = [
    "import styles from './Card.module.scss';",
    'export const Card = () => <div className={styles.title} />;'
  ].join('\n');
  const own = '.title { color: red; }\n';
  const other = '.title { color: blue; }\n';

  const { resolver } = await setup({
    '/src/Card.tsx': tsx,
    '/src/Card.module.scss': own,
    '/src/Other.scss': other
  });
  const document = doc('/src/Card.tsx', tsx);

  const result = await resolver.resolve(document, document.positionOf('styles.title', 8));
  assert.ok(result);
  assert.equal(result.targets.length, 1);
  assert.equal(result.targets[0].uri.toString(), `${ROOT}/src/Card.module.scss`);
});

test('Vue 组件跳转：全局组件与已 import 的组件都能在无 Vue 语言扩展时跳转', async () => {
  const globalUse = '<template><UserCard /></template>\n';
  const imported = [
    '<template><UserCard /></template>',
    '<script setup>',
    "import UserCard from './UserCard.vue';",
    '</script>'
  ].join('\n');

  const { resolver } = await setup({
    '/src/Page.vue': globalUse,
    '/src/Imported.vue': imported,
    '/src/UserCard.vue': '<template><div /></template>\n'
  });

  const globalDoc = doc('/src/Page.vue', globalUse);
  const globalResult = await resolver.resolve(globalDoc, globalDoc.positionOf('UserCard', 2));
  assert.ok(globalResult);
  assert.equal(globalResult.targets[0].uri.toString(), `${ROOT}/src/UserCard.vue`);

  const importedDoc = doc('/src/Imported.vue', imported);
  const importedResult = await resolver.resolve(
    importedDoc,
    importedDoc.positionOf('UserCard', 2)
  );
  assert.equal(importedResult?.targets[0].uri.toString(), `${ROOT}/src/UserCard.vue`);
});

test('JS 和 Vue JS script 块中的函数、局部变量与成员跳转到精确声明', async () => {
  for (const wrapper of ['', '<template><div /></template>\r\n<script setup>\r\n']) {
    const code = [
      'const value = 1;',
      'function run(value) { return value + 1; }',
      'const api = { execute() { return value; } };',
      'run(value);',
      'api.execute();',
      "api['execute']();"
    ].join('\r\n');
    const file = wrapper ? '/src/Page.vue' : '/src/main.js';
    const text = wrapper + code + (wrapper ? '\r\n</script>' : '');
    const { resolver } = await setup({ [file]: text });
    const document = doc(file, text);
    for (const [needle, delta, declaration] of [
      ['run(value);', 1, 'run(value) {'],
      ['run(value);', 3, 'run(value) {'],
      ['return value +', 8, 'value) {'],
      ['run(value);', 5, 'value ='],
      ['api.execute();', 6, 'execute() {'],
      ["api['execute']();", 7, 'execute() {']
    ] as const) {
      const result = await resolver.resolve(document, document.positionOf(needle, delta));
      assert.ok(result, `${file}: ${needle}`);
      assert.deepEqual(result.targets[0].range.start, document.positionOf(declaration));
    }
  }
});

test('JS/Vue 的 import 别名、命名空间和 re-export 跳转到源声明', async () => {
  for (const ext of ['js', 'vue']) {
    const script = [
      "import Card from './Card.vue';",
      "import { rename as call } from '@/barrel';",
      "import * as api from './helpers';",
      'call();',
      'api.original();'
    ].join('\n');
    const source = ext === 'vue' ? `<script>\n${script}\n</script>` : script;
    const file = `/src/main.${ext}`;
    const helper = 'export function original() {}';
    const { resolver } = await setup({
      [file]: source,
      '/src/barrel.js': "export { original as rename } from './helpers';",
      '/src/Card.vue': '<template><div /></template><script setup>const value = 1;</script>',
      '/src/helpers.js': helper
    }, { alias: { '@': 'src' } });
    const document = doc(file, source);
    for (const [needle, delta] of [['call();', 1], ['api.original();', 5]] as const) {
      const result = await resolver.resolve(document, document.positionOf(needle, delta));
      assert.equal(result?.targets[0].uri.toString(), `${ROOT}/src/helpers.js`);
      assert.equal(result?.targets[0].range.start.character, helper.indexOf('original'));
    }
    const pathResult = await resolver.resolve(document, document.positionOf('@/barrel', 3));
    assert.equal(pathResult?.targets[0].uri.toString(), `${ROOT}/src/barrel.js`);
  }
});

test('副作用 import 在前时，JS 和 Vue 的 CSS Modules 绑定仍然有效', async () => {
  for (const ext of ['js', 'vue']) {
    const script = "import './base.css';\nimport styles from './Card.module.scss';\nstyles.title;";
    const source = ext === 'vue'
      ? `<template><div :class="styles.title" /></template>\n<script setup>\n${script}\n</script>`
      : script;
    const file = `/src/main.${ext}`;
    const { resolver } = await setup({
      [file]: source,
      '/src/base.css': '.title { color: blue; }',
      '/src/Card.module.scss': '.title { color: red; }'
    });
    const document = doc(file, source);
    const result = await resolver.resolve(document, document.positionOf('styles.title', 8));
    assert.equal(result?.targets.length, 1);
    assert.equal(result?.targets[0].uri.toString(), `${ROOT}/src/Card.module.scss`);
  }
});

test('脚本注释、字符串和未定义名称不会误跳到同名符号', async () => {
  const source = 'const value = 1;\n// value\n"value";\nmissing();';
  const { resolver } = await setup({ '/src/main.js': source });
  const document = doc('/src/main.js', source);
  for (const [needle, delta] of [['// value', 4], ['"value"', 2], ['missing', 2]] as const) {
    assert.equal(await resolver.resolve(document, document.positionOf(needle, delta)), undefined);
  }
});

test('缺失或循环依赖不阻断当前 JS 的局部跳转', async () => {
  const source = "import './missing';\nimport './loop';\nfunction run() {}\nrun();";
  const { resolver } = await setup({
    '/src/main.js': source,
    '/src/loop.js': "import './main';"
  });
  const document = doc('/src/main.js', source);
  const result = await resolver.resolve(document, document.positionOf('run();', 1));
  assert.equal(result?.targets[0].range.start.line, 2);
});

test('显式 lang=js 与 CommonJS require 的成员跳转', async () => {
  const source = '<script lang="js">\nconst api = require("./helpers.cjs");\napi.run();\n</script>';
  const { resolver } = await setup({
    '/src/Page.vue': source,
    '/src/helpers.cjs': 'exports.run = function run() {};'
  });
  const document = doc('/src/Page.vue', source);
  const result = await resolver.resolve(document, document.positionOf('api.run()', 5));
  assert.equal(result?.targets[0].uri.toString(), `${ROOT}/src/helpers.cjs`);
});

test('JS 跨文件跳转优先使用未保存的依赖文档，并遵守单文件限制', async () => {
  const source = "import { run } from './helpers';\nrun();";
  const { resolver } = await setup({
    '/src/main.js': source,
    '/src/helpers.js': 'export function run() {}'
  });
  const document = doc('/src/main.js', source);
  const documents = vscode.workspace.textDocuments as vscodeTypes.TextDocument[];
  documents.push(doc('/src/helpers.js', '\n\nexport function run() {}'));
  try {
    const result = await resolver.resolve(document, document.positionOf('run();', 1));
    assert.equal(result?.targets[0].range.start.line, 2);
  } finally {
    documents.pop();
  }
  const limited = await setup({ '/src/main.js': source }, { maxFileSizeKB: 1 });
  const oversized = doc('/src/main.js', `/*${'x'.repeat(1024)}*/\n${source}`);
  assert.equal(await limited.resolver.resolve(oversized, oversized.positionOf('run();', 1)), undefined);
});

test('kebab-case 标签能匹配 PascalCase 组件文件', async () => {
  const page = '<template><user-card /></template>\n';
  const { resolver } = await setup({
    '/src/Page.vue': page,
    '/src/UserCard.vue': '<template><div /></template>\n'
  });
  const document = doc('/src/Page.vue', page);
  const result = await resolver.resolve(document, document.positionOf('user-card', 2));
  assert.ok(result);
  assert.equal(result.targets[0].uri.toString(), `${ROOT}/src/UserCard.vue`);
});

test('Vue 小驼峰、PascalCase 和连字符组件标签均支持导入绑定', async () => {
  for (const name of ['userCard', 'UserCard', 'user-card']) {
    const source = `<template><${name} /></template>\n<script setup>\nimport userCard from './UserCard.vue';\n</script>`;
    const { resolver } = await setup({
      '/src/Page.vue': source,
      '/src/UserCard.vue': '<template><div /></template>'
    });
    const document = doc('/src/Page.vue', source);
    const result = await resolver.resolve(document, document.positionOf(`<${name}`, 3));
    assert.equal(result?.targets[0].uri.toString(), `${ROOT}/src/UserCard.vue`, name);
  }
});

test('没有 jsconfig 时，默认 @/src 别名支持组件、脚本和关联样式', async () => {
  const source = `<template><UserCard /><div class="card" /></template>
<script setup>
import UserCard from '@/components/UserCard.vue';
import { run } from '@/helpers';
import '@/styles/card.css';
run();
</script>`;
  const { resolver } = await setup({
    '/src/Page.vue': source,
    '/src/components/UserCard.vue': '<template><div /></template>',
    '/src/helpers.js': 'export function run() {}',
    '/src/styles/card.css': '.card {}'
  }, { 'style.scope': 'related' });
  const document = doc('/src/Page.vue', source);
  for (const [needle, delta, target] of [
    ['<UserCard', 3, '/src/components/UserCard.vue'],
    ['run();', 1, '/src/helpers.js'],
    ['class="card"', 8, '/src/styles/card.css']
  ] as const) {
    const result = await resolver.resolve(document, document.positionOf(needle, delta));
    assert.equal(result?.targets[0].uri.toString(), ROOT + target, needle);
  }
});

test('Vue setup 模板的事件、v-model、插值和动态属性跳转到脚本声明', async () => {
  const source = `<script setup>
const count = 1;
function increment() {}
const state = { title: 'hello' };
</script>
<template>
  <button @click="increment(); increment()" :disabled="count > 2">{{ count }}</button>
  <input v-model="count" :title="state.title" />
  <div>{{ ({ text: count }).text }}</div>
</template>`;
  const { resolver } = await setup({ '/src/Page.vue': source });
  const document = doc('/src/Page.vue', source);
  for (const [needle, delta, declaration] of [
    ['@click="increment', 10, 'increment() {}'],
    [':disabled="count', 13, 'count ='],
    ['{{ count }}', 4, 'count ='],
    ['v-model="count', 11, 'count ='],
    ['state.title', 8, "title: 'hello'"],
    ['text: count', 8, 'count =']
  ] as const) {
    const result = await resolver.resolve(document, document.positionOf(needle, delta));
    assert.ok(result, needle);
    assert.deepEqual(result.targets[0].range.start, document.positionOf(declaration), needle);
    assert.ok(result.origin.start.line >= 6, 'origin 必须指向真实模板，不能返回合成代码行号');
  }
});

test('Vue 模板 v-for/slot 局部变量遮蔽脚本同名变量，离开子树后恢复外层', async () => {
  const source = `<script setup>
const item = 'outer';
const row = 'outer';
const items = [];
</script>
<template>
  <div v-for="(item, index) in items">{{ item }} {{ index }}</div>
  <Card v-slot="{ row }"><span>{{ row }}</span></Card>
  <div>{{ item + row }}</div>
</template>`;
  const { resolver } = await setup({ '/src/Page.vue': source });
  const document = doc('/src/Page.vue', source);
  for (const [needle, delta, declaration] of [
    ['{{ item }}', 4, 'item, index'],
    ['{{ index }}', 4, 'index) in'],
    ['in items', 5, 'items ='],
    ['{{ row }}', 4, 'row }'],
    ['{{ item +', 4, "item = 'outer'"],
    ['item + row', 8, "row = 'outer'"]
  ] as const) {
    const result = await resolver.resolve(document, document.positionOf(needle, delta));
    assert.ok(result, needle);
    assert.deepEqual(result.targets[0].range.start, document.positionOf(declaration), needle);
  }
});

test('Vue 模板跨文件引用函数可沿 import 跳转，静态文字和注释不跳转', async () => {
  const source = `<script setup>
import { run } from './helpers';
const count = 1;
</script>
<template>
  <button @click="run(count)">count</button>
  <div title="count" />
  <!-- {{ count }} -->
  <div v-pre>{{ count }}</div>
</template>`;
  const { resolver } = await setup({
    '/src/Page.vue': source,
    '/src/helpers.js': 'export function run() {}'
  });
  const document = doc('/src/Page.vue', source);
  const result = await resolver.resolve(document, document.positionOf('@click="run', 9));
  assert.equal(result?.targets[0].uri.toString(), `${ROOT}/src/helpers.js`);
  for (const [needle, delta] of [
    ['>count</button>', 3], ['title="count"', 9],
    ['<!-- {{ count', 10], ['v-pre>{{ count', 11]
  ] as const) {
    assert.equal(await resolver.resolve(document, document.positionOf(needle, delta)), undefined, needle);
  }
});

test('Vue reactive 包装的 composable 成员在脚本和模板中仍能追溯源定义', async () => {
  const source = `<script setup>
import { reactive as wrap } from 'vue';
import { useTable } from './useTable';
const table = wrap(useTable());
table.load();
</script>
<template><button @click="table.load()" :disabled="table.loading" /></template>`;
  const helper = `import { ref } from 'vue';
export function useTable() {
  const loading = ref(false);
  const load = () => {};
  return { load, loading };
}`;
  const { resolver } = await setup({ '/src/Page.vue': source, '/src/useTable.js': helper });
  const document = doc('/src/Page.vue', source);
  for (const [needle, delta] of [['table.load();', 8], ['@click="table.load()', 16], ['table.loading', 8]] as const) {
    const result = await resolver.resolve(document, document.positionOf(needle, delta));
    assert.equal(result?.targets[0].uri.toString(), `${ROOT}/src/useTable.js`, needle);
  }
});

test('Vue 模板中的 ref 自动解包保持变量和对象成员的精确来源', async () => {
  const source = `<script setup>
import { ref as makeRef, reactive } from 'vue';
const form = makeRef({ title: 'hello' });
const plain = reactive({ value: 1, title: 'plain' });
form.value.title;
</script>
<template><input v-model="form.title" :title="plain.title" />{{ form }}</template>`;
  const { resolver } = await setup({ '/src/Page.vue': source });
  const document = doc('/src/Page.vue', source);
  for (const [needle, delta, declaration] of [
    ['form.value.title', 12, "title: 'hello'"],
    ['v-model="form.title', 16, "title: 'hello'"],
    ['plain.title', 8, "title: 'plain'"],
    ['{{ form }}', 5, 'form = makeRef']
  ] as const) {
    const result = await resolver.resolve(document, document.positionOf(needle, delta));
    assert.ok(result, needle);
    assert.deepEqual(result.targets[0].range.start, document.positionOf(declaration), needle);
  }
});

test('slot 局部名不遮蔽组件属性，事件 $event 不误跳到脚本同名变量', async () => {
  const source = `<script setup>
import { ref } from 'vue';
const row = ref('outer');
const $event = 'outer';
</script>
<template><Card v-slot="{ row }" :title="row">{{ row }}</Card><button @click="$event" /></template>`;
  const { resolver } = await setup({ '/src/Page.vue': source });
  const document = doc('/src/Page.vue', source);
  const attribute = await resolver.resolve(document, document.positionOf(':title="row', 10));
  assert.deepEqual(attribute?.targets[0].range.start, document.positionOf('row = ref'));
  const slot = await resolver.resolve(document, document.positionOf('{{ row }}', 5));
  assert.deepEqual(slot?.targets[0].range.start, document.positionOf('row }'));
  assert.equal(await resolver.resolve(document, document.positionOf('@click="$event', 10)), undefined);
});

test('原生 HTML 标签不会被当作组件', async () => {
  const page = '<template><div class="x" /></template>\n';
  const { resolver } = await setup({ '/src/Page.vue': page });
  const document = doc('/src/Page.vue', page);
  assert.equal(await resolver.resolve(document, document.positionOf('div', 1)), undefined);
});

test('style.scope 为 related 时不返回无关文件中的同名 class', async () => {
  const html = '<html><body><div class="lonely"></div></body></html>';
  const { resolver } = await setup(
    { '/src/page.html': html, '/src/unrelated.css': '.lonely { color: red; }\n' },
    { 'style.scope': 'related' }
  );
  const document = doc('/src/page.html', html);
  assert.equal(
    await resolver.resolve(document, document.positionOf('lonely', 2)),
    undefined
  );
});

test('style.scope 默认 smart：无关联样式时回退到整个工作区', async () => {
  const html = '<html><body><div class="lonely"></div></body></html>';
  const { resolver } = await setup({
    '/src/page.html': html,
    '/src/unrelated.css': '.lonely { color: red; }\n'
  });
  const document = doc('/src/page.html', html);
  const result = await resolver.resolve(document, document.positionOf('lonely', 2));
  assert.ok(result);
  assert.equal(result.targets[0].uri.toString(), `${ROOT}/src/unrelated.css`);
});

test('多处同名定义会全部返回，且关联文件排在前面', async () => {
  const vue = [
    '<template><div class="box"></div></template>',
    '<style>',
    '@import "./a.css";',
    '</style>'
  ].join('\n');
  const { resolver } = await setup(
    {
      '/src/Page.vue': vue,
      '/src/a.css': '.box { color: red; }\n',
      '/src/b.css': '.box { color: blue; }\n'
    },
    { 'style.scope': 'workspace' }
  );
  const document = doc('/src/Page.vue', vue);
  const result = await resolver.resolve(document, document.positionOf('"box"', 2));
  assert.ok(result);
  assert.equal(result.targets.length, 2);
  assert.equal(result.targets[0].uri.toString(), `${ROOT}/src/a.css`);
});
