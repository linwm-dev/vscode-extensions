import { equal, notEqual, ok } from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as vscode from 'vscode';

interface FixtureState {
  address: string;
  marker: string;
  pid: number;
}

const runCommand = async (name: string) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      vscode.commands.executeCommand('scriptLaunchpad.' + name),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Command timed out: ' + name)), 15_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const until = async <T>(description: string, check: () => Promise<T | undefined>, timeout = 25_000): Promise<T> => {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result !== undefined) return result;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('Timed out: ' + description + await diagnostics());
};

const readService = async (path: string): Promise<FixtureState | undefined> => {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as FixtureState;
  } catch {
    return undefined;
  }
};

const readAddress = (address: string): Promise<string | undefined> =>
  fetch(address, { signal: AbortSignal.timeout(700) }).then((response) => response.text()).catch(() => undefined);

// Every timeout reports the fixture state and the open terminals, so a flaky
// run can be told apart from a real regression.
const diagnostics = async (): Promise<string> => {
  const directory = process.env.SCRIPT_LAUNCHPAD_FIXTURE_DIR;
  const terminals = vscode.window.terminals.map((terminal) => terminal.name);
  const state = directory ? await readService(join(directory, 'service.json')) : undefined;
  return ' (terminals: ' + terminals.join(', ') + '; service.json: ' + JSON.stringify(state) + ')';
};

const stopped = (state: FixtureState) =>
  until('service port released', async () => await readAddress(state.address) === undefined ? true : undefined);

const started = (path: string, previous?: FixtureState) => until('service started and responded', async () => {
  const current = await readService(path);
  if (current && current.marker !== previous?.marker && await readAddress(current.address) === current.marker) {
    return current;
  }
  return undefined;
});

export const run = async (): Promise<void> => {
  const directory = process.env.SCRIPT_LAUNCHPAD_FIXTURE_DIR;
  ok(directory);
  const stateFile = join(directory, 'service.json');
  const checks: string[] = [];
  const extension = vscode.extensions.getExtension('linwm.script-launchpad');
  ok(extension);
  await extension.activate();
  await runCommand('refresh');

  await runCommand('start');
  const first = await started(stateFile).catch(async (error: Error) => {
    const folders = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
    const terminals = vscode.window.terminals.map((terminal) => terminal.name);
    const serviceFileExists = Boolean(await readService(stateFile));
    throw new Error(error.message + ' (folders: ' + folders.join(', ') + '; terminals: '
      + terminals.join(', ') + '; service marker written: ' + serviceFileExists + ')');
  });
  equal(vscode.debug.activeDebugSession, undefined);
  checks.push('discovery and startup in a Chinese workspace path without the debugger');

  // Restart becomes available only once the extension has seen the readiness URL.
  await runCommand('restart');
  const second = await started(stateFile, first);
  if (second.address !== first.address) await stopped(first);
  notEqual(second.pid, first.pid);
  checks.push('restart replaces the process tree and releases its old port');

  const terminal = vscode.window.terminals.find((item) => item.name === 'example-web · dev');
  ok(terminal);
  terminal.dispose();
  await stopped(second);
  await runCommand('stopAll');
  checks.push('closing the terminal releases the port');

  const blocker = createServer();
  const optionsPath = join(directory, 'server-options.json');
  try {
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const address = blocker.address();
    ok(address && typeof address !== 'string');
    await writeFile(optionsPath, JSON.stringify({ port: address.port }));
    const previousTerminal = vscode.window.terminals.find((item) => item.name === 'example-web · dev');
    await runCommand('start');
    await until('failed service keeps its own terminal', async () => {
      const failedTerminal = vscode.window.terminals.find((item) => item.name === 'example-web · dev');
      return failedTerminal !== previousTerminal ? failedTerminal : undefined;
    });
    // Restart a failed session after removing the collision. A running
    // no-address fallback would still be shown as starting at this point.
    await delay(1000);
    equal((await readService(stateFile))?.marker, second.marker);
    await rm(optionsPath);
    await runCommand('restart');
    const recovered = await started(stateFile, second);
    await runCommand('stopAll');
    await stopped(recovered);
    checks.push('port conflict preserves the terminal, restart recovers, and Stop All releases the port');
  } finally {
    await rm(optionsPath, { force: true });
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }

  // VS Code uses in-memory storage under --extensionTestsPath. Verify the
  // remembered choice in this host after the manifest exposes another script.
  const previous = await readService(stateFile);
  const manifestPath = join(directory, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.scripts['dev:other'] = 'node -e "process.exit(13)"';
  await writeFile(manifestPath, JSON.stringify(manifest));
  await runCommand('refresh');
  await runCommand('start');
  await started(stateFile, previous);
  checks.push('reuses the remembered script when another environment is available');
  await writeFile(join(directory, 'passed-checks.json'), JSON.stringify(checks));
};
