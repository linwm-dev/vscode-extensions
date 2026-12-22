import { execFile, spawn } from 'node:child_process';
import process from 'node:process';
import { promisify } from 'node:util';
import { retry } from './retry.mjs';
import { workspaceRoot } from './workspace.mjs';

const execFileAsync = promisify(execFile);

/** 运行命令并返回标准输出，失败时错误信息以命令自己的提示为准。 */
export const capture = async (command, args, env = process.env) => {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: workspaceRoot,
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`没有找到命令 ${command}。`, { cause: error });
    throw new Error(error.stderr?.trim() || error.message, { cause: error });
  }
};

export const git = (...args) => capture('git', args);

/** 运行命令并把输出直接显示在终端。 */
export const run = (command, args) =>
  new Promise((resolve, reject) => {
    // Windows 上的 pnpm 可能是 .cmd，必须经过 shell。调用方只传固定参数和校验过的扩展名。
    const useShell = process.platform === 'win32' && command === 'pnpm';
    const child = useShell
      ? spawn([command, ...args].join(' '), { cwd: workspaceRoot, shell: true, stdio: 'inherit' })
      : spawn(command, args, { cwd: workspaceRoot, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} 未成功（${signal ?? code}）。`));
    });
  });

/**
 * 确认 GitHub CLI 可用并返回调用入口。
 *
 * gh 会优先使用环境变量里的令牌，令牌过期时会盖住本来有效的登录，因此验证失败后去掉它们再试一次。
 */
export const openGitHub = async () => {
  const { GH_TOKEN, GITHUB_TOKEN, ...cleanEnv } = process.env;
  const candidates = GH_TOKEN || GITHUB_TOKEN ? [process.env, cleanEnv] : [process.env];
  let lastError;
  for (const env of candidates) {
    try {
      await retry('连接 GitHub ', () => capture('gh', ['api', 'user', '--silent'], env));
      return {
        // 触发类操作不重试，避免网络中断后重复执行。
        once: (args) => capture('gh', args, env),
        json: async (args) =>
          JSON.parse(await retry('查询 GitHub ', () => capture('gh', args, env), { attempts: 5 })),
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`GitHub CLI 不可用，请运行 gh auth login：${lastError.message}`, {
    cause: lastError,
  });
};
