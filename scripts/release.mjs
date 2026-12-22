// 一键发布单个扩展：检查 → 改版本 → 提交并打标签 → 推送 → 跟踪工作流 → 核实市场版本。
// 实际上传由 .github/workflows/release.yml 完成，本机不需要保存任何市场令牌。
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { promoteUnreleased, releaseNotes } from './lib/changelog.mjs';
import { capture, git, openGitHub, run } from './lib/commands.mjs';
import { publishedVersion } from './lib/marketplace.mjs';
import { formatTag, nextVersion, parseTag, replaceVersion, suggestBump } from './lib/release.mjs';
import { retry } from './lib/retry.mjs';
import { extensionRoot, listExtensions, readManifest, workspaceRoot } from './lib/workspace.mjs';

const workflow = 'release.yml';
const releaseBranch = 'main';
const targets = ['all', 'github', 'marketplace', 'open-vsx'];

const usage = `用法：
  pnpm release                          交互选择扩展和版本
  pnpm release <扩展> [版本]            版本为 patch、minor、major 或 x.y.z
  pnpm release <扩展> [版本] --dry-run  只显示发布计划，不改动任何内容
  pnpm release --retry <标签>           重新运行某个标签的发布，已完成的渠道会跳过

选项：
  -y, --yes            跳过确认（非交互环境必填）
  --skip-integration   本机不跑集成测试，仍由发布工作流执行
  --no-wait            推送后立即结束，不等待工作流和市场
  --target <渠道>      配合 --retry，可选 ${targets.join('、')}，默认 all
  -h, --help           显示帮助`;

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  allowNegative: true,
  options: {
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
    retry: { type: 'string' },
    'skip-integration': { type: 'boolean', default: false },
    target: { type: 'string', default: 'all' },
    wait: { type: 'boolean', default: true },
    yes: { type: 'boolean', short: 'y', default: false },
  },
});

const step = (message) => console.log(`\n▶ ${message}`);
const interactive = process.stdin.isTTY && process.stdout.isTTY;

const ask = async (question) => {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(question)).trim();
  } finally {
    prompt.close();
  }
};

const choose = async (title, choices, defaultIndex = 0) => {
  console.log(`\n${title}`);
  choices.forEach(({ label }, index) => console.log(`  ${index + 1}. ${label}`));
  const answer = await ask(`输入序号（默认 ${defaultIndex + 1}）：`);
  const choice = choices[answer === '' ? defaultIndex : Number(answer) - 1];
  if (!choice) throw new Error('序号无效，已取消。');
  return choice.value;
};

const confirm = async (question) => {
  if (options.yes) return;
  if (!interactive) throw new Error('非交互环境请加 --yes 确认发布。');
  if (!/^y(?:es)?$/i.test(await ask(`\n${question}（y/N）：`))) throw new Error('已取消。');
};

const tagExists = async (tag) =>
  (await capture('git', ['tag', '--list', tag])) !== '' ||
  (await retry('查询远端标签', () => git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`))) !==
    '';

/** 上一个版本之后改动过这个扩展的提交，从新到旧。 */
const commitsSince = async (name, tag) => {
  const hasTag = (await git('tag', '--list', tag)) !== '';
  const range = hasTag ? [`${tag}..HEAD`] : ['-20'];
  const log = await git('log', '--format=%B%x00', ...range, '--', `extensions/${name}`);
  return log
    .split('\0')
    .map((message) => message.trim())
    .filter(Boolean);
};

/** 发布提交必须直接落在最新的 main 上，否则标签会指向未合入或过期的代码。 */
const verifyRepository = async () => {
  const branch = await git('branch', '--show-current');
  if (branch !== releaseBranch) {
    throw new Error(`请先切换到 ${releaseBranch}，当前分支是 ${branch || '游离状态'}。`);
  }
  if (await git('status', '--porcelain')) throw new Error('工作区有未提交的改动，请先处理。');
  await retry('拉取远端状态', () =>
    git(
      'fetch',
      '--quiet',
      'origin',
      `refs/heads/${releaseBranch}:refs/remotes/origin/${releaseBranch}`,
    ),
  );
  const upstream = `origin/${releaseBranch}`;
  if ((await git('rev-list', '--count', `HEAD..${upstream}`)) !== '0') {
    throw new Error(`本地 ${releaseBranch} 落后于远端，请先更新。`);
  }
  return git('log', '--oneline', `${upstream}..HEAD`);
};

const selectExtension = async () => {
  const names = await listExtensions();
  if (positionals[0]) {
    if (!names.includes(positionals[0])) {
      throw new Error(`没有扩展 ${positionals[0]}，可选：${names.join('、')}`);
    }
    return positionals[0];
  }
  if (!interactive) throw new Error(`请指定扩展。\n\n${usage}`);
  const choices = await Promise.all(
    names.map(async (name) => {
      const { version } = await readManifest(extensionRoot(name));
      const { length } = await commitsSince(name, formatTag(name, version));
      return { value: name, label: `${name} ${version}（发布后有 ${length} 个提交）` };
    }),
  );
  return choose('选择要发布的扩展：', choices);
};

/**
 * 清单版本还没有标签时，说明版本号已随功能一起改好，直接发布它；否则从当前版本升级。
 */
const planVersion = async (name, current, commits) => {
  const bump = positionals[1];
  if (!(await tagExists(formatTag(name, current)))) {
    if (bump && bump !== current) {
      throw new Error(`当前版本 ${current} 还没有发布，请去掉版本参数先发布它。`);
    }
    return current;
  }
  if (bump) return nextVersion(current, bump);
  if (!interactive) throw new Error('请指定版本：patch、minor、major 或 x.y.z。');
  const levels = ['patch', 'minor', 'major'];
  const choices = levels.map((level) => ({
    value: nextVersion(current, level),
    label: `${level} → ${nextVersion(current, level)}`,
  }));
  return choose('选择新版本：', choices, levels.indexOf(suggestBump(commits)));
};

/** 修改版本文件并运行检查；任何一步失败都把文件恢复原样。 */
const prepareRelease = async ({ name, tag, files }) => {
  const changed = files.filter(({ before, after }) => before !== after);
  // Ctrl+C 会同时终止子进程，由下面的 catch 恢复文件后再退出。
  const ignoreInterrupt = () => {};
  process.on('SIGINT', ignoreInterrupt);
  try {
    for (const { path, after } of changed) await writeFile(path, after);
    step('运行检查');
    await run('pnpm', ['check']);
    if (!options['skip-integration']) {
      await run('pnpm', ['--filter', name, 'run', 'test:integration']);
    }
    step('打包');
    await run('pnpm', ['--filter', name, 'run', 'package']);
    if (changed.length > 0) {
      step('提交');
      const paths = changed.map(({ path }) => path);
      await run('git', [
        'commit',
        '--quiet',
        '-m',
        `chore(${name}): 发布 ${tag.version}`,
        '--',
        ...paths,
      ]);
    }
  } catch (error) {
    for (const { path, before } of changed) await writeFile(path, before);
    if (changed.length > 0) console.error('\n已恢复版本号和变更日志。');
    throw error;
  } finally {
    process.off('SIGINT', ignoreInterrupt);
  }
  await run('git', ['tag', tag.name]);
};

const pushRelease = async (tag) => {
  step(`推送 ${releaseBranch} 和 ${tag}`);
  const refs = [releaseBranch, `refs/tags/${tag}`];
  try {
    await retry('推送', () => run('git', ['push', '--atomic', 'origin', ...refs]));
  } catch (error) {
    throw new Error(
      `推送失败，提交和标签仍在本地。网络恢复后运行：\n  git push --atomic origin ${refs.join(' ')}`,
      { cause: error },
    );
  }
};

/** 每个渠道对应工作流中的一个任务，状态变化时才输出一行。 */
const watchWorkflow = async (github, runId) => {
  const reported = new Map();
  const deadline = Date.now() + 30 * 60_000;
  while (Date.now() < deadline) {
    const state = await github.json([
      'run',
      'view',
      String(runId),
      '--json',
      'status,conclusion,jobs,url',
    ]);
    if (reported.size === 0) console.log(state.url);
    for (const { name, status, conclusion } of state.jobs) {
      const label = conclusion || status;
      if (reported.get(name) !== label) console.log(`  ${name}：${label}`);
      reported.set(name, label);
    }
    if (state.status === 'completed') return state;
    await sleep(10_000);
  }
  throw new Error('等待工作流超过 30 分钟，请在 GitHub Actions 页面查看。');
};

const findTagRun = async (github, tag) => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const [latest] = await github.json([
      ...['run', 'list', '--workflow', workflow, '--branch', tag, '--event', 'push'],
      ...['--limit', '1', '--json', 'databaseId'],
    ]);
    if (latest) return latest.databaseId;
    await sleep(3000);
  }
  throw new Error('标签已推送，但没有等到发布工作流启动，请在 GitHub Actions 页面查看。');
};

/** 市场接收后还要自动扫描，通常几分钟到十几分钟后才对外显示新版本。 */
const waitForMarketplace = async (manifest, version) => {
  step('等待市场验证');
  const id = `${manifest.publisher}.${manifest.name}`;
  const deadline = Date.now() + 20 * 60_000;
  while (Date.now() < deadline) {
    // 单次查询失败不影响发布结果，下一轮继续。
    const current = await publishedVersion(id).catch(() => undefined);
    if (current === version) {
      console.log(
        `✔ 市场已显示 ${version}：https://marketplace.visualstudio.com/items?itemName=${id}`,
      );
      return;
    }
    await sleep(20_000);
  }
  console.log(`市场仍在验证 ${version}，稍后可在扩展页面确认。`);
};

const followRelease = async (github, runId, { manifest, tag, version, target }) => {
  step('跟踪发布工作流');
  const { conclusion, url } = await watchWorkflow(github, runId);
  if (conclusion !== 'success') {
    throw new Error(
      `发布工作流未全部成功：${url}\n修复后运行 pnpm release --retry ${tag}，已完成的渠道会跳过。`,
    );
  }
  if (target === 'all' || target === 'marketplace') await waitForMarketplace(manifest, version);
  console.log(`\n✔ ${manifest.displayName} ${version} 发布完成。`);
};

const retryRelease = async () => {
  const tag = options.retry;
  const { name, version } = parseTag(tag);
  if (!targets.includes(options.target)) {
    throw new Error(`--target 可选：${targets.join('、')}`);
  }
  const manifest = await readManifest(extensionRoot(name));
  const github = await openGitHub();
  await confirm(`重新发布 ${tag} 到 ${options.target}？`);
  const output = await github.once([
    ...['workflow', 'run', workflow, '--ref', releaseBranch],
    ...['-f', `tag=${tag}`, '-f', `target=${options.target}`],
  ]);
  const runId = /\/actions\/runs\/(\d+)/.exec(output)?.[1];
  if (!options.wait || !runId) {
    console.log(output || '已触发发布工作流。');
    return;
  }
  await followRelease(github, runId, { manifest, tag, version, target: options.target });
};

const main = async () => {
  if (options.help) return console.log(usage);
  if (positionals.length > 2) throw new Error(`参数过多。\n\n${usage}`);
  process.chdir(workspaceRoot);
  if (options.retry) return retryRelease();
  if (options.target !== 'all') throw new Error('--target 只能和 --retry 一起使用。');

  const unpushed = await verifyRepository();
  const name = await selectExtension();
  const root = extensionRoot(name);
  const manifest = await readManifest(root);
  const commits = await commitsSince(name, formatTag(name, manifest.version));
  const version = await planVersion(name, manifest.version, commits);
  const tag = formatTag(name, version);
  if (version !== manifest.version && (await tagExists(tag)))
    throw new Error(`标签 ${tag} 已存在。`);

  const manifestPath = join(root, 'package.json');
  const changelogPath = join(root, 'CHANGELOG.md');
  const manifestText = await readFile(manifestPath, 'utf8');
  const changelogText = await readFile(changelogPath, 'utf8');
  const nextManifest =
    version === manifest.version
      ? manifestText
      : replaceVersion(manifestText, manifest.version, version);
  let nextChangelog = changelogText;
  if (!releaseNotes(changelogText, version)) {
    try {
      nextChangelog = promoteUnreleased(changelogText, version);
    } catch (error) {
      const history = commits.map((message) => `  - ${message.split('\n', 1)[0]}`).join('\n');
      throw new Error(
        `${error.message}\n请先写好面向用户的变更说明并提交。上一版之后的提交：\n${history || '  （无）'}`,
        { cause: error },
      );
    }
  }

  step(`发布计划：${manifest.displayName} ${manifest.version} → ${version}（${tag}）`);
  console.log(releaseNotes(nextChangelog, version));
  if (unpushed) console.log(`\n以下本地提交会一起推送到 ${releaseBranch}：\n${unpushed}`);
  if (options['dry-run']) return console.log('\n试运行结束，没有改动任何内容。');

  // 提前确认 GitHub 登录可用，避免推送后才发现无法跟踪结果。
  const github = options.wait ? await openGitHub() : undefined;
  await confirm('确认后将自动检查、提交、打标签、推送并公开发布，继续吗？');
  await prepareRelease({
    name,
    tag: { name: tag, version },
    files: [
      { path: manifestPath, before: manifestText, after: nextManifest },
      { path: changelogPath, before: changelogText, after: nextChangelog },
    ],
  });
  await pushRelease(tag);
  if (!github) return console.log(`\n✔ ${tag} 已推送，发布工作流会自动运行。`);
  await followRelease(github, await findTagRun(github, tag), {
    manifest,
    tag,
    version,
    target: 'all',
  });
};

try {
  await main();
} catch (error) {
  console.error(`\n✖ ${error.message}`);
  process.exitCode = 1;
}
