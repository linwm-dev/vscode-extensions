import { isDeepStrictEqual } from 'node:util';
import { parseChangelog, unreleasedHeading } from './changelog.mjs';
import { minimumVSCodeVersion, repositoryUrl } from './workspace.mjs';

const requiredFiles = ['README.md', 'CHANGELOG.md', 'LICENSE', 'tsconfig.json', 'src/extension.ts'];

/** 这些脚本由 CI 和发布流程统一调用，各扩展必须完全一致。 */
const sharedScripts = {
  build: 'node ../../scripts/build-extension.mjs',
  watch: 'node ../../scripts/build-extension.mjs --watch',
  lint: 'eslint . --max-warnings 0',
  typecheck: 'tsc --noEmit',
  'compile-tests': 'tsc',
  'vscode:prepublish': 'pnpm run build',
  package: 'node ../../scripts/package-extension.mjs',
};

/** 返回扩展违反的约定，空数组表示通过。 */
export const lintExtension = ({ directory, manifest, changelog, workspaceReadme, hasFile }) => {
  const problems = [];
  const expect = (condition, message) => {
    if (!condition) problems.push(message);
  };
  const expectField = (field, actual, expected) =>
    expect(isDeepStrictEqual(actual, expected), `${field} 应为 ${JSON.stringify(expected)}`);

  expectField('name', manifest.name, directory);
  expectField('publisher', manifest.publisher, 'linwm');
  expectField('license', manifest.license, 'MIT');
  expectField('main', manifest.main, './dist/extension.js');
  expectField('repository', manifest.repository, {
    type: 'git',
    url: `${repositoryUrl}.git`,
    directory: `extensions/${directory}`,
  });
  expectField(
    'homepage',
    manifest.homepage,
    `${repositoryUrl}/tree/main/extensions/${directory}#readme`,
  );
  expectField('bugs', manifest.bugs, { url: `${repositoryUrl}/issues` });

  for (const field of ['displayName', 'description', 'icon']) {
    expect(manifest[field], `缺少 ${field}`);
  }
  for (const [script, command] of Object.entries(sharedScripts)) {
    expectField(`scripts.${script}`, manifest.scripts?.[script], command);
  }
  expect(manifest.scripts?.['test:integration'], '缺少 scripts.test:integration');
  expect(
    !manifest.dependencies,
    '运行时依赖会打包进 dist，请放在 devDependencies，不要使用 dependencies',
  );

  for (const file of requiredFiles) expect(hasFile(file), `缺少文件 ${file}`);
  for (const file of ['dist/extension.js', manifest.icon, 'LICENSE', 'CHANGELOG.md']) {
    if (file) expect(manifest.files?.includes(file), `files 应包含 ${file}`);
  }
  // dist 是构建产物，检出后不一定存在。
  for (const file of manifest.files ?? []) {
    if (!file.startsWith('dist/')) expect(hasFile(file), `files 中的 ${file} 不存在`);
  }

  try {
    const minimum = minimumVSCodeVersion(manifest);
    expectField(
      'devDependencies.@types/vscode',
      manifest.devDependencies?.['@types/vscode'],
      minimum,
    );
  } catch (error) {
    problems.push(error.message);
  }

  const latest = parseChangelog(changelog).find((section) => section.title !== unreleasedHeading);
  expect(
    latest?.title === manifest.version,
    `CHANGELOG.md 最新版本（${latest?.title ?? '无'}）与清单版本（${manifest.version}）不一致`,
  );
  expect(latest?.notes, `CHANGELOG.md 的 ${manifest.version} 小节没有内容`);
  expect(
    workspaceReadme.includes(`(extensions/${directory}/README.md)`),
    '根目录 README.md 的扩展列表中没有这个扩展',
  );
  return problems;
};
