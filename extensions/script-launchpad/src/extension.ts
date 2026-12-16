import { relative, sep } from 'node:path';
import * as vscode from 'vscode';
import {
  ignoredDirectories, packageWatchPattern, scanFolder, type LaunchScript, type Service,
} from './discovery';
import { isActive, openAddress, ServiceRunner, serviceSettings } from './runner';
import { commandsForService, type ServiceCommand } from './serviceCommands';
import { scriptLabel, ServicesView, servicesViewId } from './servicesView';

const ID = 'scriptLaunchpad';
const lastScriptKey = (id: string): string => ID + '.lastScript.' + id;
let shutdown: (() => Promise<void>) | undefined;
type ServiceTarget = string | Pick<Service, 'id'>;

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
  const availableCommands = (id: string) => commandsForService(runner.sessions.get(id), catalog.has(id));
  const view = new ServicesView(context.extensionUri, services, runner.sessions, remembered, () => ({
    scanning,
    message: vscode.env.remoteName ? '请在本地编辑器窗口中启动脚本。' : undefined,
  }), availableCommands);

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

  const chooseService = async (
    entry: ServiceTarget | undefined,
    name: ServiceCommand,
  ): Promise<Service | undefined> => {
    await scanned;
    const available = (service: Service) => availableCommands(service.id).includes(name);
    if (entry !== undefined) {
      const id = typeof entry === 'string' ? entry : entry?.id;
      return services().find((service) => service.id === id && available(service));
    }

    const choices = services().filter(available);
    if (!choices.length) {
      void vscode.window.showInformationMessage('没有可执行此操作的脚本。');
      return;
    }
    if (choices.length === 1) return choices[0];
    return (await vscode.window.showQuickPick(choices.map((service) => ({
      service, label: service.name, description: service.groupName + ' · ' + service.relativePath,
    })), { placeHolder: '选择项目脚本', matchOnDescription: true }))?.service;
  };

  const chooseScript = async (service: Service, force: boolean): Promise<LaunchScript | undefined> => {
    const last = remembered(service.id);
    const previous = service.scripts.find((script) => script.name === last);
    if (service.scripts.length === 1) return service.scripts[0];
    if (!force && previous && serviceSettings(service).get('skipEnvPickWhenRemembered', false)) return previous;

    const scripts = previous ? [previous, ...service.scripts.filter((script) => script !== previous)] : service.scripts;
    const choices = scripts.map((script) => ({
      script, label: scriptLabel(service, script),
      description: script.name === last ? '上次使用 · ' + script.name : script.name,
    }));
    return (await vscode.window.showQuickPick(choices, { placeHolder: '选择 ' + service.name + ' 要运行的脚本' }))?.script;
  };

  const locked = new Set<string>();
  const launch = async (entry: ServiceTarget | undefined, name: 'start' | 'switchEnvironment' | 'restart') => {
    const service = await chooseService(entry, name);
    if (!service || locked.has(service.id)) return;
    locked.add(service.id);
    try {
      const previous = runner.sessions.get(service.id);
      const restart = name === 'restart';
      const script = restart && previous
        ? service.scripts.find((candidate) => candidate.name === previous.script.name) ?? await chooseScript(service, true)
        : await chooseScript(service, name === 'switchEnvironment');
      if (!eligible() || !script || disposed) return;
      if (!catalog.get(service.id)?.scripts.some((candidate) => candidate.name === script.name)) {
        void vscode.window.showWarningMessage('启动脚本已变化，请刷新列表后重新选择。');
        return;
      }
      if (restart && previous) await runner.stop(previous);
      const latest = catalog.get(service.id);
      const currentScript = latest?.scripts.find((candidate) => candidate.name === script.name);
      if (!latest || !currentScript || disposed || !eligible()) return;
      runner.start(latest, currentScript);
      await context.workspaceState.update(lastScriptKey(service.id), currentScript.name);
      refreshView();
    } finally {
      locked.delete(service.id);
    }
  };

  const command = (name: string, action: (entry?: ServiceTarget) => Promise<void>) =>
    vscode.commands.registerCommand(ID + '.' + name, async (entry?: ServiceTarget) => {
      if (disposed || !eligible()) return;
      try {
        await action(entry);
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      }
    });

  context.subscriptions.push(log, status,
    vscode.window.registerWebviewViewProvider(servicesViewId, view),
    command('start', (entry) => launch(entry, 'start')),
    command('switchEnvironment', (entry) => launch(entry, 'switchEnvironment')),
    command('restart', (entry) => launch(entry, 'restart')),
    command('refresh', scan),
    command('stopAll', () => runner.stopAll()),
    command('stop', async (entry) => {
      const service = await chooseService(entry, 'stop');
      const session = service && runner.sessions.get(service.id);
      if (session) await runner.stop(session);
    }),
    command('showTerminal', async (entry) => {
      const service = await chooseService(entry, 'showTerminal');
      if (service) runner.sessions.get(service.id)?.terminal?.show();
    }),
    command('open', async (entry) => {
      const service = await chooseService(entry, 'open');
      const address = service && runner.sessions.get(service.id)?.address;
      if (address && !(await openAddress(address))) throw new Error('无法打开访问地址。');
    }),
    command('copy', async (entry) => {
      const service = await chooseService(entry, 'copy');
      const address = service && runner.sessions.get(service.id)?.address;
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
