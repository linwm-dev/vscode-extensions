import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import * as vscode from 'vscode';
import { MAX_ICON_BYTES, scriptKey, scriptType, type LaunchScript, type Service } from './discovery';
import { isActive, serviceSettings, type Session } from './runner';
import type { ExternalRun } from './external';
import { isServiceCommand, type ServiceCommand } from './serviceCommands';

export const servicesViewId = 'scriptLaunchpad.scripts';

// The display name configured in `envLabels` for the script's environment.
export const customLabel = (service: Service, script: LaunchScript): string | undefined => {
  const labels = serviceSettings(service).get<Record<string, unknown>>('envLabels', {});
  const label = labels && Object.hasOwn(labels, script.environment) ? labels[script.environment] : undefined;
  return typeof label === 'string' && label.trim() ? label : undefined;
};

export const scriptLabel = (service: Service, script: LaunchScript): string =>
  customLabel(service, script) ?? script.environment;

interface ScriptRow {
  id: string;
  serviceId: string;
  // The full script name, such as dev:test. It is the row title.
  scriptName: string;
  // Display name from `envLabels`, shown next to the script name when set.
  alias?: string;
  // The package.json script body, shown under the script name.
  command: string;
  // external: already running outside the extension, for example in a
  // terminal the user opened.
  phase: Session['phase'] | 'external';
  address?: string;
  // The process id of an outside run.
  pid?: number;
  detail?: string;
  // Epoch milliseconds of an active script, for its running uptime.
  startedAt?: number;
  // Milliseconds a finished or failed script ran.
  duration?: number;
  // The script last launched from this package; its card opens by default.
  lastUsed: boolean;
  commands: ServiceCommand[];
}

// Scripts of a card that share the part of their name before the first colon.
interface ScriptSection {
  type: string;
  rows: ScriptRow[];
}

// One card per package. The webview decides how sections are titled.
interface ScriptCard {
  id: string;
  name: string;
  directory: string;
  relativePath: string;
  // The package's favicon as a data URI. Without one the view draws a
  // lettered badge, so every package has an icon.
  icon?: string;
  sections: ScriptSection[];
}

interface ServiceGroup {
  id: string;
  name: string;
  cards: ScriptCard[];
}

const viewActions = new Set(['refresh', 'stopAll']);

const iconTypes: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export class ServicesView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  // Icon file path → data URI, or null once reading failed. Icons are sent as
  // data URIs so the webview never needs access to workspace files.
  private readonly icons = new Map<string, string | null>();
  // Cached icons to read again; they stay on screen until the new read is done.
  private staleIcons = new Set<string>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly services: () => Service[],
    private readonly sessions: ReadonlyMap<string, Session>,
    private readonly workspaceState: () => { message?: string; scanning: boolean },
    private readonly commands: (serviceId: string, scriptName: string) => ServiceCommand[],
    private readonly lastScript: (serviceId: string) => string | undefined,
    private readonly external: () => ReadonlyMap<string, ExternalRun>,
    private readonly onShow: () => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.onShow();
    const { webview } = view;
    const resources = vscode.Uri.joinPath(this.extensionUri, 'resources');
    webview.options = { enableScripts: true, localResourceRoots: [resources] };
    const script = webview.asWebviewUri(vscode.Uri.joinPath(resources, 'services-view.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(resources, 'services-view.css'));
    const nonce = randomBytes(24).toString('base64');
    const messages = webview.onDidReceiveMessage((message: unknown) => this.receive(message));
    const visible = view.onDidChangeVisibility(() => {
      if (view.visible) this.onShow();
      this.refresh();
    });
    view.onDidDispose(() => {
      messages.dispose();
      visible.dispose();
      if (this.view === view) this.view = undefined;
    });
    webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${style}">
  <title>项目脚本</title>
</head>
<body>
  <header class="toolbar">
    <label class="search">
      <span class="icon" data-icon="search" aria-hidden="true"></span>
      <input id="filter" type="search" placeholder="筛选脚本或包…" aria-label="筛选脚本或包"
        autocomplete="off" spellcheck="false">
    </label>
    <button type="button" id="fold-groups" class="icon-button" disabled
      title="折叠全部" aria-label="折叠全部"><span class="icon" data-icon="fold" aria-hidden="true"></span></button>
    <button type="button" id="refresh" class="icon-button" data-action="refresh"
      title="刷新脚本列表" aria-label="刷新脚本列表"><span class="icon" data-icon="refresh" aria-hidden="true"></span></button>
    <button type="button" id="stop-all" class="icon-button danger" data-action="stopAll" disabled
      title="没有需要停止的脚本" aria-label="停止全部脚本"><span class="icon" data-icon="stopAll" aria-hidden="true"></span></button>
  </header>
  <p id="summary" class="visually-hidden" role="status"></p>
  <section id="live" class="live" aria-label="运行中的脚本" hidden></section>
  <main id="services" aria-label="脚本列表" aria-busy="true"></main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  refresh(): void {
    if (!this.view?.visible) return;

    // A script removed from package.json keeps its row while it runs, so the
    // session stays visible and can still be stopped.
    const live = new Map<string, LaunchScript[]>();
    for (const session of this.sessions.values()) {
      if (!isActive(session)) continue;
      const scripts = live.get(session.service.id) ?? [];
      scripts.push(session.script);
      live.set(session.service.id, scripts);
    }

    const groups = new Map<string, ServiceGroup>();
    let running = 0;
    let active = 0;
    for (const service of this.services()) {
      let group = groups.get(service.groupId);
      if (!group) {
        group = { id: service.groupId, name: service.groupName, cards: [] };
        groups.set(service.groupId, group);
      }

      const scripts = [...service.scripts];
      for (const script of live.get(service.id) ?? []) {
        if (!scripts.some((candidate) => candidate.name === script.name)) scripts.push(script);
      }

      const last = this.lastScript(service.id);
      const sections = new Map<string, ScriptRow[]>();
      for (const script of scripts) {
        const key = scriptKey(service.id, script.name);
        const session = this.sessions.get(key);
        const outside = isActive(session) ? undefined : this.external().get(key);
        const phase = outside ? 'external' : session?.phase ?? 'idle';
        if (phase === 'running') running++;
        if (isActive(session)) active++;
        const ended = phase === 'finished' || phase === 'failed';
        const type = scriptType(script.name);
        const rows = sections.get(type) ?? [];
        rows.push({
          id: key,
          serviceId: service.id,
          scriptName: script.name,
          alias: customLabel(service, script),
          command: script.command,
          phase,
          address: outside ? outside.address : phase === 'running' ? session?.address : undefined,
          pid: outside?.pid,
          detail: outside ? undefined : session?.detail,
          startedAt: !outside && isActive(session) ? session?.startedAt : undefined,
          duration: !outside && ended && session?.endedAt ? session.endedAt - session.startedAt : undefined,
          lastUsed: last === script.name,
          commands: this.commands(service.id, script.name),
        });
        sections.set(type, rows);
      }

      group.cards.push({
        id: service.id,
        name: service.name,
        directory: service.directory,
        relativePath: service.relativePath,
        icon: this.icon(service.icon),
        sections: [...sections].map(([type, rows]) => ({ type, rows })),
      });
    }

    void this.view.webview.postMessage({
      type: 'state', groups: [...groups.values()], running, active, ...this.workspaceState(),
    });
  }

  // Read every icon again on its next use, so a changed favicon shows after a
  // scan without the old one flickering away first.
  clearIcons(): void {
    this.staleIcons = new Set(this.icons.keys());
  }

  // Returns the cached data URI and starts reading an icon not seen yet; the
  // view refreshes once it has been read.
  private icon(path: string | undefined): string | undefined {
    if (!path) return undefined;
    const cached = this.icons.get(path);
    if (cached !== undefined && !this.staleIcons.has(path)) return cached ?? undefined;
    const type = iconTypes[extname(path).toLowerCase()];
    if (!type) return undefined;
    this.staleIcons.delete(path);
    this.icons.set(path, cached ?? null);
    void readFile(path).then((data) => {
      const next = data.length > MAX_ICON_BYTES ? null : 'data:' + type + ';base64,' + data.toString('base64');
      if (next === this.icons.get(path)) return;
      this.icons.set(path, next);
      this.refresh();
    }, () => this.icons.set(path, null));
    return cached ?? undefined;
  }

  private receive(message: unknown): void {
    if (typeof message !== 'object' || message === null || !('type' in message)) return;
    if (message.type === 'ready') {
      this.refresh();
      return;
    }

    if (message.type !== 'action' || !('action' in message) || typeof message.action !== 'string') return;
    const { action } = message;
    if (viewActions.has(action)) {
      void vscode.commands.executeCommand('scriptLaunchpad.' + action);
    } else if (isServiceCommand(action) && 'serviceId' in message && 'scriptName' in message
      && typeof message.serviceId === 'string' && typeof message.scriptName === 'string'
      && this.commands(message.serviceId, message.scriptName).includes(action)) {
      void vscode.commands.executeCommand('scriptLaunchpad.' + action, {
        serviceId: message.serviceId, scriptName: message.scriptName,
      });
    }
  }
}
