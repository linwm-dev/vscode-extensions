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

export const createAddressReader = (onAddress: (address: string) => void) => {
  let pending = '';

  const readLine = (line: string) => {
    const match = /\bLocal:\s*(https?:\/\/\S+)/i.exec(stripVTControlCharacters(line));
    if (!match) return;
    let address: URL;
    try {
      address = new URL(match[1]);
    } catch {
      return;
    }
    if (!address.username && !address.password) onAddress(address.href);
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

const killWindowsTree = (pid: number): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(windowsTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: STOP_TIMEOUT_MS,
    }, (error) => error ? reject(error) : resolve());
  });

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

  constructor(
    directory: string,
    manager: PackageManager,
    script: string,
    events: ProcessEvents,
    startedWithoutAddress: () => void,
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
    const readers = [this.child.stdout, this.child.stderr].map((stream) => {
      const reader = createAddressReader((address) => {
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
        if (!this.leaderExited) await killWindowsTree(pid);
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
          deadline = setTimeout(() => reject(new Error('等待服务退出超时。')), STOP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  }
}
