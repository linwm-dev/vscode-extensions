import { relative, sep } from 'node:path';
import * as vscode from 'vscode';
import {
  ignoredDirectories, packageWatchPattern, scanFolder, scriptKey, type LaunchScript, type Service,
} from './discovery';
import { findExternalRuns, stopExternalRun, type ExternalRun } from './external';
import { isActive, openAddress, ServiceRunner, serviceSettings } from './runner';
import { commandsForService, type ServiceCommand } from './serviceCommands';
import { scriptLabel, ServicesView, servicesViewId } from './servicesView';

const ID = 'scriptLaunchpad';
const lastScriptKey = (id: string): string => ID + '.lastScript.' + id;
let shutdown: (() => Promise<void>) | undefined;

// A script row raises a command with the package and the script it belongs to.
interface ScriptTarget {
  serviceId: string;
  scriptName: string;
}

interface ScriptChoice {
  service: Service;
  script: LaunchScript;
}

export const activate = (context: vscode.ExtensionContext): void => {
  const log = vscode.window.createOutputChannel('项目脚本');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = servicesViewId + '.focus';
  status.tooltip = '打开项目脚本视图';

  let catalog = new Map<string, Service>();
  let disposed = false;
  let scanning = false;
  const eligible = () => vscode.workspace.isTrusted && !vscode.env.remoteName;
  const localFolders = () => (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === 'file');
  const remembered = (id: string) => context.workspaceState.get<string>(lastScriptKey(id));
  const services = (): Service[] => {
    const available = new Map(catalog);
    for (const session of runner.sessions.values()) {
      if (isActive(session) && !available.has(session.service.id)) {
        available.set(session.service.id, session.service);
      }
    }
    return [...available.values()];
  };

  const refreshView = () => {
    if (disposed) return;
    view.refresh();
    let running = 0;
    for (const session of runner.sessions.values()) {
      if (session.phase === 'running') running++;
    }
    if (running) {
      status.text = '$(server-process) ' + running + ' 个脚本运行中';
      status.show();
    } else {
      status.hide();
    }
  };
  const runner = new ServiceRunner(refreshView);

  // Scripts already running outside the extension, by script key. The
  // machine is scanned when the view is shown, after a refresh and before a
  // start, never in the background.
  let external = new Map<string, ExternalRun>();
  let externalScan: Promise<void> | undefined;
  let externalScannedAt = 0;
  const RECENT_SCAN_MS = 3_000;
  const scanExternal = (force = false): Promise<void> => {
    if (disposed || !eligible()) return Promise.resolve();
    if (externalScan) return externalScan;
    if (!force && Date.now() - externalScannedAt < RECENT_SCAN_MS) return Promise.resolve();
    const targets = [...catalog.values()].map((service) => ({
      id: service.id,
      directory: service.directory,
      scripts: service.scripts.map(({ name, command }) => ({ name, command })),
      preferNetwork: serviceSettings(service).get('preferNetworkAddress', true),
    }));
    const own = [...runner.sessions.values()].flatMap((session) => session.process?.pid ?? []);
    externalScan = findExternalRuns(targets, own).then((runs) => {
      external = new Map(runs.map((run) => [scriptKey(run.serviceId, run.scriptName), run]));
    }, (error: unknown) => {
      log.appendLine('检测已运行的脚本失败。' + String(error));
    }).finally(() => {
      externalScan = undefined;
      externalScannedAt = Date.now();
      refreshView();
    });
    return externalScan;
  };

  const availableCommands = (serviceId: string, scriptName: string): ServiceCommand[] => commandsForService(
    runner.sessions.get(scriptKey(serviceId, scriptName)),
    catalog.get(serviceId)?.scripts.some((script) => script.name === scriptName) ?? false,
    external.get(scriptKey(serviceId, scriptName)),
  );
  const view = new ServicesView(context.extensionUri, services, runner.sessions, () => ({
    scanning,
    message: vscode.env.remoteName ? '请在本地编辑器窗口中启动脚本。' : undefined,
  }), availableCommands, remembered, () => external, () => { void scanExternal(); });

  let scanVersion = 0;
  let scanned = Promise.resolve();
  const scan = (): Promise<void> => {
    if (disposed || !eligible()) return scanned;

    const version = ++scanVersion;
    scanning = true;
    view.refresh();
    scanned = scanned.then(async () => {
      if (disposed || version !== scanVersion) return;
      const folders = localFolders();
      const results = await Promise.allSettled(folders.map((folder) => {
        const config = vscode.workspace.getConfiguration(ID, folder.uri);
        return scanFolder({ path: folder.uri.fsPath, name: folder.name }, {
          exclude: config.get('exclude', []),
          scripts: config.get('scripts', {}),
        });
      }));
      if (disposed || version !== scanVersion) return;

      const discovered = new Map<string, Service>();
      for (const [index, result] of results.entries()) {
        const folder = folders[index];
        if (result.status === 'rejected') {
          log.appendLine(folder.name + '：扫描失败。' + String(result.reason));
          continue;
        }
        for (const warning of result.value.warnings) log.appendLine(folder.name + '：' + warning);
        for (const service of result.value.services) {
          // In an overlapping multi-root workspace prefer the most specific group.
          const previous = discovered.get(service.id);
          if (!previous || previous.groupId.length < service.groupId.length) {
            discovered.set(service.id, service);
          }
        }
      }
      catalog = discovered;
      view.clearIcons();
      void scanExternal(true);
    }).catch((error: unknown) => log.appendLine('扫描失败。' + String(error))).finally(() => {
      if (version === scanVersion) {
        scanning = false;
        refreshView();
      }
    });
    return scanned;
  };

  let timer: NodeJS.Timeout | undefined;
  const scheduleScan = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { void scan(); }, 250);
  };

  let watchers: vscode.FileSystemWatcher[] = [];
  const watchFolders = () => {
    for (const watcher of watchers) watcher.dispose();
    watchers = eligible() ? localFolders().map((folder) => {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, packageWatchPattern));
      const changed = (uri: vscode.Uri) => {
        const parts = relative(folder.uri.fsPath, uri.fsPath).split(sep);
        if (!parts.some((part) => ignoredDirectories.includes(part))) scheduleScan();
      };
      watcher.onDidCreate(changed);
      watcher.onDidChange(changed);
      watcher.onDidDelete(changed);
      return watcher;
    }) : [];
    void scan();
  };

  const resolve = (target: ScriptTarget): ScriptChoice | undefined => {
    const service = services().find((candidate) => candidate.id === target.serviceId);
    const script = service?.scripts.find((candidate) => candidate.name === target.scriptName);
    return service && script ? { service, script } : undefined;
  };

  const withCommand = (name: ServiceCommand): ScriptChoice[] => services().flatMap((service) =>
    service.scripts
      .filter((script) => availableCommands(service.id, script.name).includes(name))
      .map((script) => ({ service, script })));

  const isLastUsed = ({ service, script }: ScriptChoice): boolean => remembered(service.id) === script.name;

  const pick = async (choices: ScriptChoice[], placeHolder: string): Promise<ScriptChoice | undefined> => {
    const sorted = [...choices].sort((left, right) => Number(isLastUsed(right)) - Number(isLastUsed(left)));
    return (await vscode.window.showQuickPick(sorted.map((choice) => ({
      choice,
      label: choice.service.name + ' · ' + scriptLabel(choice.service, choice.script),
      description: (isLastUsed(choice) ? '上次使用 · ' : '') + choice.script.name,
      detail: choice.service.groupName + ' · ' + choice.service.relativePath,
    })), { placeHolder, matchOnDescription: true, matchOnDetail: true }))?.choice;
  };

  // Without a target the command palette has to choose a script first.
  const choose = async (name: ServiceCommand): Promise<ScriptChoice | undefined> => {
    await scanned;
    const choices = withCommand(name);
    if (!choices.length) {
      void vscode.window.showInformationMessage('没有可执行此操作的脚本。');
      return;
    }
    return choices.length === 1 ? choices[0] : pick(choices, '选择项目脚本');
  };

  // "Start" reuses the last script of a package when the setting allows it.
  const chooseForStart = async (): Promise<ScriptChoice | undefined> => {
    await scanned;
    const choices = withCommand('start');
    if (!choices.length) {
      void vscode.window.showInformationMessage('没有可启动的脚本。');
      return;
    }
    if (choices.length === 1) return choices[0];
    const reused = choices.filter((choice) => isLastUsed(choice)
      && serviceSettings(choice.service).get('skipEnvPickWhenRemembered', false));
    return reused.length === 1 ? reused[0] : pick(choices, '选择要启动的脚本');
  };

  const locked = new Set<string>();
  const launch = async (target: ScriptTarget | undefined, name: 'start' | 'pickScript' | 'restart') => {
    await scanned;
    const chosen = target
      ? resolve(target)
      : name === 'start' ? await chooseForStart() : await choose(name === 'pickScript' ? 'start' : 'restart');
    if (!chosen || disposed || !eligible()) return;

    const key = scriptKey(chosen.service.id, chosen.script.name);
    if (locked.has(key)) return;
    locked.add(key);
    try {
      const previous = runner.sessions.get(key);
      if (name === 'restart' && previous) await runner.stop(previous);
      // A script already running elsewhere would start a second copy, often
      // on another port, so ask first.
      if (name !== 'restart' && !isActive(previous)) {
        await scanExternal(true);
        const outside = external.get(key);
        if (outside && !isActive(runner.sessions.get(key))) {
          const choice = await vscode.window.showWarningMessage(
            chosen.script.name + ' 已在其他终端运行（' + outside.address + '，进程 ' + outside.pid + '）。',
            '打开', '再启动一份',
          );
          if (choice === '打开') {
            if (!(await openAddress(outside.address))) throw new Error('无法打开访问地址。');
            return;
          }
          if (choice !== '再启动一份') return;
        }
      }
      const latest = catalog.get(chosen.service.id);
      const currentScript = latest?.scripts.find((script) => script.name === chosen.script.name);
      if (!latest || !currentScript) {
        void vscode.window.showWarningMessage('启动脚本已变化，请刷新列表后重新选择。');
        return;
      }
      if (disposed || !eligible()) return;
      runner.start(latest, currentScript);
      await context.workspaceState.update(lastScriptKey(latest.id), currentScript.name);
      refreshView();
    } finally {
      locked.delete(key);
    }
  };

  // The extension's own session behind a command and, unless that session is
  // active, the outside run of the same script. The palette asks only once.
  const targetOf = async (target: ScriptTarget | undefined, name: ServiceCommand) => {
    const chosen = target ? resolve(target) : await choose(name);
    if (!chosen) return {};
    const key = scriptKey(chosen.service.id, chosen.script.name);
    const session = runner.sessions.get(key);
    return { session, outside: isActive(session) ? undefined : external.get(key) };
  };
  const sessionOf = async (target: ScriptTarget | undefined, name: ServiceCommand) =>
    (await targetOf(target, name)).session;

  // Ends a script running outside the extension after the user confirms, and
  // only if a fresh scan still finds the same process behind it.
  const stopOutside = async (outside: ExternalRun) => {
    const confirmed = await vscode.window.showWarningMessage(
      '停止在其他终端运行的 ' + outside.scriptName + '？将结束进程 ' + outside.pid + ' 及其子进程。',
      { modal: true }, '停止',
    );
    if (confirmed !== '停止') return;
    await scanExternal(true);
    const current = external.get(scriptKey(outside.serviceId, outside.scriptName));
    if (current?.pid !== outside.pid) return;
    await stopExternalRun(current);
    await scanExternal(true);
  };

  const command = (name: string, action: (target?: ScriptTarget) => Promise<void>) =>
    vscode.commands.registerCommand(ID + '.' + name, async (target?: ScriptTarget) => {
      if (disposed || !eligible()) return;
      try {
        await action(target);
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      }
    });

  context.subscriptions.push(log, status,
    vscode.window.registerWebviewViewProvider(servicesViewId, view),
    command('start', (target) => launch(target, 'start')),
    command('pickScript', (target) => launch(target, 'pickScript')),
    command('restart', (target) => launch(target, 'restart')),
    command('refresh', scan),
    command('stopAll', () => runner.stopAll()),
    command('stop', async (target) => {
      const { session, outside } = await targetOf(target, 'stop');
      if (outside) await stopOutside(outside);
      else if (session) await runner.stop(session);
    }),
    command('showTerminal', async (target) => {
      const session = await sessionOf(target, 'showTerminal');
      session?.terminal?.show();
    }),
    command('open', async (target) => {
      const { session, outside } = await targetOf(target, 'open');
      const address = outside?.address ?? session?.address;
      if (address && !(await openAddress(address))) throw new Error('无法打开访问地址。');
    }),
    command('copy', async (target) => {
      const { session, outside } = await targetOf(target, 'copy');
      const address = outside?.address ?? session?.address;
      if (address) {
        await vscode.env.clipboard.writeText(address);
        vscode.window.setStatusBarMessage('已复制访问地址', 2500);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(watchFolders),
    vscode.workspace.onDidGrantWorkspaceTrust(watchFolders),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(ID)) scheduleScan();
    }),
    {
      dispose() {
        disposed = true;
        clearTimeout(timer);
        for (const watcher of watchers) watcher.dispose();
      },
    },
  );
  shutdown = async () => {
    disposed = true;
    try {
      await runner.stopAll();
    } catch (error) {
      log.appendLine(String(error));
    }
  };
  watchFolders();
};

export const deactivate = (): Promise<void> | undefined => shutdown?.();
