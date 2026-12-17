import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { isScriptName, type PackageManager } from './discovery';

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

interface ProcessEvents {
  output: (text: string) => void;
  address: (url: string) => void;
  exit: (result: ProcessExit) => void;
}

const STARTUP_GRACE_MS = 10_000;
const STOP_TIMEOUT_MS = 5_000;
const MAX_LINE_LENGTH = 8_192;

const windowsTool = (name: string): string =>
  win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);

export const launchCommand = (manager: PackageManager, script: string, platform = process.platform) => {
  if (!isScriptName(script)) throw new Error('不支持的脚本名。');
  return platform === 'win32'
    ? { file: windowsTool('cmd.exe'), args: ['/d', '/s', '/c', manager + ' run ' + script] }
    : { file: manager, args: ['run', script] };
};

// Labelled lines name the addresses a dev server can be opened at. Vite,
// Next.js, Nuxt, Create React App and Storybook print `Local:` and, when the
// server listens on the LAN, `Network:` (CRA: `On Your Network:`);
// webpack-dev-server prints `Loopback:` and `On Your Network (IPv4):`.
const LABELLED_ADDRESS = /\b(Local|Loopback|Network|On Your Network(?: \(IPv[46]\))?):\s*(https?:\/\/\S+)/i;

// Other tools such as the Angular CLI only mention a loopback URL inside a
// sentence ("open your browser on http://localhost:4200/"). Such a URL is
// reported as a fallback; the process takes it only while no address is known,
// so later log lines that happen to contain a localhost URL (proxy errors, API
// calls) cannot replace the address of a running server.
const LOOPBACK_ADDRESS = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?(?:\/[^\s'"<>`]*)?/i;

// Sentence punctuation right after a URL belongs to the sentence, and
// webpack-dev-server separates several addresses on one line with commas.
const TRAILING_PUNCTUATION = /[.,;:!?)\]}*]+$/;

// A wildcard bind address cannot be opened in a browser on every platform.
const WILDCARD_HOSTS = new Set(['0.0.0.0', '[::]']);

const toAddress = (text: string): string | undefined => {
  let address: URL;
  try {
    address = new URL(text);
  } catch {
    return undefined;
  }
  if (address.username || address.password) return undefined;
  if (WILDCARD_HOSTS.has(address.hostname)) address.hostname = 'localhost';
  return address.href;
};

// network: a LAN address such as http://192.168.1.5:5173/; local: a loopback
// address the server labelled itself; fallback: a loopback URL found in text.
export type AddressKind = 'network' | 'local' | 'fallback';

export const createAddressReader = (onAddress: (address: string, kind: AddressKind) => void) => {
  let pending = '';

  const readLine = (line: string) => {
    const plain = stripVTControlCharacters(line);
    const labelled = LABELLED_ADDRESS.exec(plain);
    if (labelled) {
      const address = toAddress(labelled[2].replace(TRAILING_PUNCTUATION, ''));
      const local = /^(?:Local|Loopback)$/i.test(labelled[1]);
      if (address) onAddress(address, local ? 'local' : 'network');
      return;
    }
    const loopback = LOOPBACK_ADDRESS.exec(plain);
    const address = loopback && toAddress(loopback[0].replace(TRAILING_PUNCTUATION, ''));
    if (address) onAddress(address, 'fallback');
  };

  return {
    write(chunk: string) {
      const lines = (pending + chunk).split(/\r\n|\n|\r/);
      pending = (lines.pop() ?? '').slice(-MAX_LINE_LENGTH);
      for (const line of lines) readLine(line);
    },
    end() {
      readLine(pending);
      pending = '';
    },
  };
};

// Among LAN addresses, home and office networks (192.168.x.x) come before
// 10.x.x.x, and both before 172.16-31.x.x, which is mostly Docker, WSL and
// Hyper-V virtual adapters that other devices cannot reach.
export const lanRank = (address: string): number => {
  const host = new URL(address).hostname;
  if (host.startsWith('192.168.')) return 3;
  if (host.startsWith('10.')) return 2;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return 1;
  return 0;
};

// Higher is better. The preferred kind (LAN or loopback) outranks the other,
// and a fallback address only counts while nothing better is known.
export const addressScore = (address: string, kind: AddressKind, preferNetwork: boolean): number => {
  if (kind === 'fallback') return 0;
  const preferred = (kind === 'network') === preferNetwork;
  return (preferred ? 20 : 10) + (kind === 'network' ? lanRank(address) : 0);
};

const killWindowsTree = (pid: number): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(windowsTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: STOP_TIMEOUT_MS,
    }, (error) => error ? reject(error) : resolve());
  });

// Ends a process and everything it started. Used for processes the extension
// did not start, so it never relies on them leading a process group.
export const stopProcessTree = (pid: number): Promise<void> => {
  if (process.platform === 'win32') return killWindowsTree(pid);
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return Promise.reject(error);
  }
  return Promise.resolve();
};

const sendGroupSignal = (pid: number, signal: NodeJS.Signals): boolean => {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
};

export class DevProcess {
  private readonly child: ChildProcess;
  private readonly closed: Promise<void>;
  private readonly startupTimer: NodeJS.Timeout;
  private finished = false;
  private leaderExited = false;
  private stopping?: Promise<void>;

  // The launcher's process id, so a scan for outside runs can skip this tree.
  get pid(): number | undefined {
    return this.child.pid;
  }

  constructor(
    directory: string,
    manager: PackageManager,
    script: string,
    events: ProcessEvents,
    startedWithoutAddress: () => void,
    preferNetwork = true,
  ) {
    const { file, args } = launchCommand(manager, script);
    this.child = spawn(file, args, {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? '1' },
      windowsHide: true,
      // A dedicated process group allows POSIX to signal the entire service.
      detached: process.platform !== 'win32',
    });
    this.startupTimer = setTimeout(startedWithoutAddress, STARTUP_GRACE_MS);

    let failure: Error | undefined;
    // Shared by stdout and stderr. An address replaces the current one when it
    // scores at least as high, so a restarted server that prints a new port
    // still updates; a fallback never replaces a known address.
    let best = -1;
    const readers = [this.child.stdout, this.child.stderr].map((stream) => {
      const reader = createAddressReader((address, kind) => {
        const score = addressScore(address, kind, preferNetwork);
        if (kind === 'fallback' ? best >= 0 : score < best) return;
        best = score;
        clearTimeout(this.startupTimer);
        events.address(address);
      });
      stream?.setEncoding('utf8').on('data', (chunk: string) => {
        events.output(chunk);
        reader.write(chunk);
      });
      return reader;
    });
    this.child.once('error', (error) => {
      failure = error;
      clearTimeout(this.startupTimer);
    });
    this.child.once('exit', () => {
      this.leaderExited = true;
      clearTimeout(this.startupTimer);
    });
    this.closed = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.finished = true;
        clearTimeout(this.startupTimer);
        for (const reader of readers) reader.end();
        resolve();
        events.exit({ code, signal, error: failure });
      });
    });
  }

  stop(): Promise<void> {
    this.stopping ??= this.stopTree().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private async stopTree(): Promise<void> {
    clearTimeout(this.startupTimer);
    const pid = this.child.pid;
    if (pid && !this.finished) {
      if (process.platform === 'win32') {
        // An exited leader no longer proves that its numeric PID belongs to us.
        // taskkill also fails when the process is already gone, which is not a
        // failed stop: the wait below decides whether it really went away.
        if (!this.leaderExited) await killWindowsTree(pid).catch(() => undefined);
      } else if (sendGroupSignal(pid, 'SIGTERM')) {
        await Promise.race([this.closed, delay(750)]);
        sendGroupSignal(pid, 'SIGKILL');
      }
    }
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.closed,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('等待脚本退出超时。')), STOP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  }
}

// The command that hands an http(s) address to the system's default browser,
// or undefined for anything else. Arguments are passed without a shell, so
// characters such as & in a query string stay literal.
export const browserCommand = (
  address: string,
  platform: NodeJS.Platform = process.platform,
): [string, string[]] | undefined => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return undefined;
  if (platform === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', url.href]];
  if (platform === 'darwin') return ['open', [url.href]];
  return ['xdg-open', [url.href]];
};
