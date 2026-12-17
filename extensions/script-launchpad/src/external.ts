import { execFile } from 'node:child_process';
import { readlink } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { lanRank, stopProcessTree } from './process';

// Finds package scripts that are already running outside the extension, for
// example `pnpm dev` typed into a terminal: their dev server would otherwise
// be started a second time. A run is a process tree whose command line points
// into a package directory, that listens on a TCP port, and whose arguments
// match one of the package's scripts. One-off scripts that listen on nothing
// are not reported.

export interface ProcessInfo {
  pid: number;
  ppid: number;
  command: string;
}

export interface Listener {
  pid: number;
  host: string;
  port: number;
}

// What the detector needs to know about a package.
export interface ExternalTarget {
  id: string;
  directory: string;
  scripts: Array<{ name: string; command: string }>;
  preferNetwork: boolean;
}

export interface ExternalRun {
  serviceId: string;
  scriptName: string;
  // The topmost process of the run inside the package, and its whole tree
  // with descendants first, so stopping it ends every process it started.
  pid: number;
  pids: number[];
  port: number;
  address: string;
}

const SCAN_TIMEOUT_MS = 8_000;
const MAX_OUTPUT = 32 * 1024 * 1024;

// The package manager and launcher words a script may start with; whatever
// follows names the program that actually runs.
const LAUNCHERS = new Set(['cross-env', 'env', 'npx', 'exec', 'dotenv', '--']);
// Scripts that only call another script cannot be told apart by arguments.
const DELEGATES = new Set(['npm', 'pnpm', 'yarn', 'bun', 'run-s', 'run-p', 'npm-run-all', 'concurrently']);
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '*', '']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

const unquote = (word: string): string => word.replace(/^["']+|["']+$/g, '');

// Windows compares paths case-insensitively and accepts both slashes.
const normalize = (text: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? text.replace(/\//g, '\\').toLowerCase() : text;

const words = (text: string): string[] => text.trim().split(/\s+/).map(unquote).filter(Boolean);

// A program word matches a path segment such as `vite` in
// `node_modules\vite\bin\vite.js`, ignoring script and binary extensions.
const programName = (segment: string): string => segment.replace(/\.(?:c?js|mjs|cmd|exe|ps1|sh)$/i, '');

interface ScriptPattern {
  program: string;
  args: string[];
}

// The program and arguments of each command in a script body, without
// environment assignments and launchers. `vite --mode test && echo done`
// gives vite with `--mode test` and echo with `done`.
export const scriptPatterns = (command: string, platform: NodeJS.Platform = process.platform): ScriptPattern[] =>
  command.split(/&&|\|\||[;|&]/).flatMap((segment) => {
    const parts = words(normalize(segment, platform));
    let index = 0;
    while (index < parts.length && (/^[a-z_][a-z0-9_]*=/i.test(parts[index]) || LAUNCHERS.has(parts[index]))) index++;
    const program = parts[index];
    if (!program || DELEGATES.has(program)) return [];
    const name = programName(program.split(/[\\/]/).pop() ?? program);
    return [{ program: name, args: parts.slice(index + 1) }];
  });

// How well a script matches the command lines of a process tree: undefined
// when its program or any argument is missing, else 1 + the argument count,
// so `vite --mode test` beats a plain `vite` when both match.
export const matchScore = (scriptCommand: string, commandLines: string[],
  platform: NodeJS.Platform = process.platform): number | undefined => {
  const tokens = commandLines.flatMap((line) => words(normalize(line, platform)));
  const segments = new Set(tokens.flatMap((token) => token.split(/[\\/]/).map(programName)));
  let best: number | undefined;
  for (const { program, args } of scriptPatterns(scriptCommand, platform)) {
    if (!segments.has(program)) continue;
    const matched = args.every((arg) => tokens.some((token) => token === arg
      || token.endsWith('\\' + arg) || token.endsWith('/' + arg)));
    if (matched) best = Math.max(best ?? 0, 1 + args.length);
  }
  return best;
};

// Splits `host:port`, `[::1]:3000` or `*:5173`.
const splitEndpoint = (endpoint: string): { host: string; port: number } | undefined => {
  const match = /^\[?(.*?)\]?:(\d+)$/.exec(endpoint.trim());
  if (!match) return undefined;
  const port = Number(match[2]);
  return port > 0 && port < 65_536 ? { host: match[1], port } : undefined;
};

// `netstat -ano` on Windows. A listening row is matched by its zero remote
// address rather than by the state text, which Windows translates.
export const parseNetstat = (text: string): Listener[] => text.split(/\r?\n/).flatMap((line) => {
  const parts = line.trim().split(/\s+/);
  if (parts[0]?.toUpperCase() !== 'TCP' || parts.length < 5) return [];
  if (parts[2] !== '0.0.0.0:0' && parts[2] !== '[::]:0') return [];
  const endpoint = splitEndpoint(parts[1]);
  const pid = Number(parts[parts.length - 1]);
  return endpoint && pid > 0 ? [{ pid, ...endpoint }] : [];
});

// `lsof -nP -iTCP -sTCP:LISTEN -Fpn`: a `p<pid>` line, then `n<host:port>`
// lines for that process.
export const parseLsof = (text: string): Listener[] => {
  const listeners: Listener[] = [];
  let pid = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid > 0) {
      const endpoint = splitEndpoint(line.slice(1));
      if (endpoint) listeners.push({ pid, ...endpoint });
    }
  }
  return listeners;
};

// `ss -ltnpH` on Linux without lsof.
export const parseSs = (text: string): Listener[] => text.split(/\r?\n/).flatMap((line) => {
  const parts = line.trim().split(/\s+/);
  const endpoint = parts[3] ? splitEndpoint(parts[3]) : undefined;
  if (!endpoint) return [];
  return [...line.matchAll(/pid=(\d+)/g)].map((match) => ({ pid: Number(match[1]), ...endpoint }));
});

// `ps -axo pid=,ppid=,args=`.
export const parsePs = (text: string): ProcessInfo[] => text.split(/\r?\n/).flatMap((line) => {
  const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
  return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : [];
});

// The JSON PowerShell prints for Win32_Process: one object, or an array.
export const parseWindowsProcesses = (text: string): ProcessInfo[] => {
  const parsed: unknown = JSON.parse(text.trim() || '[]');
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return [];
    const { ProcessId: pid, ParentProcessId: ppid, CommandLine: command } = item as Record<string, unknown>;
    return typeof pid === 'number' && typeof ppid === 'number'
      ? [{ pid, ppid, command: typeof command === 'string' ? command : '' }]
      : [];
  });
};

// The best LAN IPv4 address of this machine, ranked like printed addresses.
const lanAddress = (): string | undefined => {
  const candidates = Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry) => entry.address);
  return candidates.sort((left, right) =>
    lanRank('http://' + right + '/') - lanRank('http://' + left + '/'))[0];
};

const addressFor = (listener: Listener, preferNetwork: boolean, lan: () => string | undefined): string => {
  let host = listener.host;
  if (WILDCARD_HOSTS.has(host)) host = (preferNetwork ? lan() : undefined) ?? 'localhost';
  else if (LOOPBACK_HOSTS.has(host)) host = 'localhost';
  if (host.includes(':')) host = '[' + host + ']';
  return 'http://' + host + ':' + listener.port + '/';
};

// The script runs found in a process and port snapshot. `excluded` holds the
// extension's own processes; their trees and ancestors are never reported.
export const matchExternalRuns = (
  targets: ExternalTarget[],
  processes: ProcessInfo[],
  listeners: Listener[],
  excluded: Iterable<number>,
  platform: NodeJS.Platform = process.platform,
  lan: () => string | undefined = lanAddress,
  // Working directories of listening processes where the system can tell
  // them (macOS and Linux), for scripts such as `node server.js` whose
  // command line holds no path.
  cwds: ReadonlyMap<number, string> = new Map(),
): ExternalRun[] => {
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const children = new Map<number, number[]>();
  for (const info of processes) {
    if (info.pid === info.ppid) continue;
    children.set(info.ppid, [...children.get(info.ppid) ?? [], info.pid]);
  }
  // Descendants first, then the process itself.
  const tree = (pid: number, seen = new Set<number>()): number[] => {
    if (seen.has(pid)) return [];
    seen.add(pid);
    return [...(children.get(pid) ?? []).flatMap((child) => tree(child, seen)), pid];
  };
  const ancestors = (pid: number): number[] => {
    const found: number[] = [];
    let current = byPid.get(pid);
    while (current && current.ppid !== current.pid && !found.includes(current.ppid) && byPid.has(current.ppid)) {
      found.push(current.ppid);
      current = byPid.get(current.ppid);
    }
    return found;
  };

  const blocked = new Set<number>();
  for (const pid of excluded) {
    for (const member of tree(pid)) blocked.add(member);
    for (const ancestor of ancestors(pid)) blocked.add(ancestor);
  }

  // The most specific package wins, so a monorepo root never claims a run
  // that belongs to one of its packages.
  const pathSep = platform === 'win32' ? '\\' : '/';
  const packages = targets.map((target) => ({ target, directory: normalize(target.directory, platform) }))
    .sort((left, right) => right.directory.length - left.directory.length);
  const packageOf = (info: ProcessInfo) => {
    const cwd = cwds.get(info.pid);
    const command = normalize(info.command + (cwd ? ' ' + cwd + pathSep : ''), platform);
    return packages.find(({ directory }) => command.includes(directory + pathSep)
      || command.includes(directory + '"') || command.endsWith(directory))?.target;
  };

  const ports = new Map<number, Listener[]>();
  for (const listener of listeners) ports.set(listener.pid, [...ports.get(listener.pid) ?? [], listener]);

  const owners = new Map<number, ExternalTarget>();
  for (const info of processes) {
    if (blocked.has(info.pid)) continue;
    const target = packageOf(info);
    if (target) owners.set(info.pid, target);
  }

  const runs: ExternalRun[] = [];
  const claimed = new Set<string>();
  for (const [pid, target] of owners) {
    // Only the topmost process of the package in a tree starts a run.
    if (ancestors(pid).some((ancestor) => owners.get(ancestor) === target)) continue;
    const members = tree(pid);
    const listening = members.flatMap((member) => ports.get(member) ?? []).sort((left, right) => left.port - right.port);
    if (!listening.length) continue;

    const lines = members.map((member) => byPid.get(member)?.command ?? '');
    let best: { name: string; score: number } | undefined;
    for (const script of target.scripts) {
      const score = matchScore(script.command, lines, platform);
      if (score !== undefined && score > (best?.score ?? 0)) best = { name: script.name, score };
    }
    if (!best) continue;
    const key = target.id + '\u0000' + best.name;
    if (claimed.has(key)) continue;
    claimed.add(key);
    runs.push({
      serviceId: target.id,
      scriptName: best.name,
      pid,
      pids: members,
      port: listening[0].port,
      address: addressFor(listening[0], target.preferNetwork, lan),
    });
  }
  return runs;
};

const run = (file: string, args: string[]): Promise<string> => new Promise((resolve, reject) => {
  execFile(file, args, {
    windowsHide: true,
    timeout: SCAN_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT,
    encoding: 'utf8',
  }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

const systemRoot = (): string => process.env.SystemRoot ?? 'C:\\Windows';

// UTF-8 output keeps command lines with non-ASCII paths intact.
const WINDOWS_PROCESS_QUERY = '[Console]::OutputEncoding=[Text.Encoding]::UTF8;'
  + 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';

const readProcesses = async (): Promise<ProcessInfo[]> => {
  if (process.platform === 'win32') {
    const shell = systemRoot() + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    return parseWindowsProcesses(await run(shell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_QUERY]));
  }
  return parsePs(await run('ps', ['-axo', 'pid=,ppid=,args=']));
};

const readListeners = async (): Promise<Listener[]> => {
  if (process.platform === 'win32') return parseNetstat(await run(systemRoot() + '\\System32\\netstat.exe', ['-ano']));
  try {
    return parseLsof(await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']));
  } catch (error) {
    // lsof exits with 1 when nothing listens; Linux may lack it entirely.
    if ((error as { code?: unknown }).code === 1) return [];
    return parseSs(await run('ss', ['-ltnpH']));
  }
};

// The working directory of each listening process. Windows offers no
// supported way to read another process's directory, so there it is empty.
const readCwds = async (pids: number[]): Promise<Map<number, string>> => {
  const cwds = new Map<number, string>();
  if (process.platform === 'linux') {
    await Promise.all(pids.map(async (pid) => {
      try {
        cwds.set(pid, await readlink('/proc/' + pid + '/cwd'));
      } catch {
        // Another user's process, or gone already.
      }
    }));
  } else if (process.platform === 'darwin' && pids.length) {
    try {
      let pid = 0;
      for (const line of (await run('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')])).split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line.startsWith('n') && pid > 0) cwds.set(pid, line.slice(1));
      }
    } catch {
      // Without working directories only command lines identify packages.
    }
  }
  return cwds;
};

// Takes a fresh snapshot of the machine and returns the runs in it.
export const findExternalRuns = async (targets: ExternalTarget[], excluded: Iterable<number>): Promise<ExternalRun[]> => {
  if (!targets.length) return [];
  const [processes, listeners] = await Promise.all([readProcesses(), readListeners()]);
  const cwds = await readCwds([...new Set(listeners.map((listener) => listener.pid))]);
  return matchExternalRuns(targets, processes, listeners, [process.pid, ...excluded], process.platform, lanAddress, cwds);
};

// Ends a run found earlier: the whole tree on Windows, every member on POSIX,
// where an outside process is usually not the leader of its own group.
export const stopExternalRun = async (found: ExternalRun): Promise<void> => {
  if (process.platform === 'win32') {
    await stopProcessTree(found.pid);
    return;
  }
  for (const pid of found.pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
};
