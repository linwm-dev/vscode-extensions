import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { LaunchScript, Service } from './discovery';
import { isActive, serviceSettings, type Session } from './runner';
import { isServiceCommand, type ServiceCommand } from './serviceCommands';

export const servicesViewId = 'scriptLaunchpad.scripts';

export const scriptLabel = (service: Service, script: LaunchScript): string => {
  const labels = serviceSettings(service).get<Record<string, unknown>>('envLabels', {});
  const label = labels && Object.hasOwn(labels, script.environment) ? labels[script.environment] : undefined;
  return typeof label === 'string' && label.trim() ? label : script.environment;
};

interface ServiceCard {
  id: string;
  name: string;
  directory: string;
  relativePath: string;
  phase: Session['phase'];
  environment?: string;
  remembered?: string;
  environmentCount: number;
  address?: string;
  detail?: string;
  commands: ServiceCommand[];
}

interface ServiceGroup {
  id: string;
  name: string;
  cards: ServiceCard[];
}

const viewActions = new Set(['refresh', 'stopAll']);

export class ServicesView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly services: () => Service[],
    private readonly sessions: ReadonlyMap<string, Session>,
    private readonly remembered: (id: string) => string | undefined,
    private readonly workspaceState: () => { message?: string; scanning: boolean },
    private readonly commands: (id: string) => ServiceCommand[],
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const { webview } = view;
    const resources = vscode.Uri.joinPath(this.extensionUri, 'resources');
    webview.options = { enableScripts: true, localResourceRoots: [resources] };
    const script = webview.asWebviewUri(vscode.Uri.joinPath(resources, 'services-view.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(resources, 'services-view.css'));
    const nonce = randomBytes(24).toString('base64');
    const messages = webview.onDidReceiveMessage((message: unknown) => this.receive(message));
    const visible = view.onDidChangeVisibility(() => this.refresh());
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
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${style}">
  <title>项目脚本</title>
</head>
<body>
  <header class="toolbar">
    <p id="summary" class="summary" role="status"></p>
    <div class="toolbar-actions">
      <button type="button" id="stop-all" class="button stop" data-action="stopAll" disabled>停止全部</button>
      <button type="button" id="fold-groups" class="button icon-button" disabled
        title="折叠全部分组" aria-label="折叠全部分组"><span class="icon-fold" aria-hidden="true"></span></button>
      <button type="button" id="refresh" class="button icon-button" data-action="refresh"
        title="刷新脚本列表" aria-label="刷新脚本列表"><span class="icon icon-refresh" aria-hidden="true">↻</span></button>
    </div>
  </header>
  <main id="services" aria-label="脚本列表" aria-busy="true"></main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  refresh(): void {
    if (!this.view?.visible) return;

    const groups = new Map<string, ServiceGroup>();
    let running = 0;
    let active = 0;
    for (const service of this.services()) {
      let group = groups.get(service.groupId);
      if (!group) {
        group = { id: service.groupId, name: service.groupName, cards: [] };
        groups.set(service.groupId, group);
      }

      const session = this.sessions.get(service.id);
      const previous = service.scripts.find((script) => script.name === this.remembered(service.id));
      if (session?.phase === 'running') running++;
      if (isActive(session)) active++;
      group.cards.push({
        id: service.id,
        name: service.name,
        directory: service.directory,
        relativePath: service.relativePath,
        phase: session?.phase ?? 'idle',
        environment: session && session.phase !== 'idle' ? scriptLabel(service, session.script)
          : !previous && service.scripts.length === 1 ? scriptLabel(service, service.scripts[0]) : undefined,
        remembered: previous ? scriptLabel(service, previous) : undefined,
        environmentCount: service.scripts.length,
        address: session?.phase === 'running' ? session.address : undefined,
        detail: session?.detail,
        commands: this.commands(service.id),
      });
    }

    void this.view.webview.postMessage({
      type: 'state', groups: [...groups.values()], running, active, ...this.workspaceState(),
    });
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
    } else if (isServiceCommand(action) && 'id' in message && typeof message.id === 'string'
      && this.commands(message.id).includes(action)) {
      void vscode.commands.executeCommand('scriptLaunchpad.' + action, message.id);
    }
  }
}
