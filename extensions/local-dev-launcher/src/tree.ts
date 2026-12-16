import * as vscode from 'vscode';
import type { LaunchScript, Service } from './discovery';
import { isActive, serviceSettings, type Session } from './runner';

interface Group {
  id: string;
  label: string;
  services: Service[];
}

export type TreeEntry = Group | Service;

export const isService = (entry: TreeEntry): entry is Service => 'scripts' in entry;

export const scriptLabel = (service: Service, script: LaunchScript): string => {
  const labels = serviceSettings(service).get<Record<string, string>>('envLabels', {});
  return Object.hasOwn(labels, script.environment) && labels[script.environment]?.trim()
    ? labels[script.environment]
    : script.environment;
};

const statusLabels = {
  idle: '未启动',
  starting: '启动中',
  running: '运行中',
  stopping: '停止中',
  failed: '异常退出',
};

const statusIcons = {
  idle: new vscode.ThemeIcon('circle-outline'),
  starting: new vscode.ThemeIcon('loading~spin'),
  running: new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('testing.iconPassed')),
  stopping: new vscode.ThemeIcon('loading~spin'),
  failed: new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed')),
};

export class ServicesTree implements vscode.TreeDataProvider<TreeEntry>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(
    private readonly services: () => Service[],
    private readonly sessions: ReadonlyMap<string, Session>,
    private readonly remembered: (id: string) => string | undefined,
  ) {}

  refresh(): void {
    this.changed.fire();
  }

  dispose(): void {
    this.changed.dispose();
  }

  getChildren(entry?: TreeEntry): TreeEntry[] {
    if (entry) return isService(entry) ? [] : entry.services;

    const groups = new Map<string, Group>();
    for (const service of this.services()) {
      let group = groups.get(service.groupId);
      if (!group) {
        group = { id: service.groupId, label: service.groupName, services: [] };
        groups.set(group.id, group);
      }
      group.services.push(service);
    }
    return [...groups.values()];
  }

  getTreeItem(entry: TreeEntry): vscode.TreeItem {
    if (!isService(entry)) {
      const group = new vscode.TreeItem(entry.label, vscode.TreeItemCollapsibleState.Expanded);
      group.id = 'group:' + entry.id;
      group.iconPath = vscode.ThemeIcon.Folder;
      return group;
    }

    const session = this.sessions.get(entry.id);
    const phase = session?.phase ?? 'idle';
    const remembered = entry.scripts.find((script) => script.name === this.remembered(entry.id));
    const item = new vscode.TreeItem(entry.name);
    item.id = 'service:' + entry.id;
    item.iconPath = statusIcons[phase];
    item.contextValue = phase;
    if (phase === 'running' && session?.address) item.contextValue = 'runningAddress';
    if ((phase === 'idle' || phase === 'failed') && session?.terminal) item.contextValue += 'Terminal';
    item.description = [
      statusLabels[phase],
      isActive(session) && session ? scriptLabel(entry, session.script) : undefined,
      phase === 'idle' && remembered ? '上次 ' + scriptLabel(entry, remembered) : undefined,
      phase === 'running' ? session?.address ?? '地址未识别' : undefined,
    ].filter(Boolean).join(' · ');
    item.tooltip = [entry.directory, statusLabels[phase], session?.detail, session?.address]
      .filter(Boolean).join('\n');
    return item;
  }
}
