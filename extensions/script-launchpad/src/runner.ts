import * as vscode from 'vscode';
import type { LaunchScript, Service } from './discovery';
import { DevProcess, type ProcessExit } from './process';

type Phase = 'idle' | 'starting' | 'running' | 'stopping' | 'failed' | 'finished';

export interface Session {
  service: Service;
  script: LaunchScript;
  phase: Phase;
  process?: DevProcess;
  terminal?: vscode.Terminal;
  address?: string;
  detail?: string;
}

export const isActive = (session?: Session): boolean =>
  session?.phase === 'starting' || session?.phase === 'running' || session?.phase === 'stopping';

export const serviceSettings = (service: Service) =>
  vscode.workspace.getConfiguration('scriptLaunchpad', vscode.Uri.file(service.groupId));

export const openAddress = (address: string): Thenable<boolean> => vscode.env.openExternal(vscode.Uri.parse(address));

export class ServiceRunner {
  readonly sessions = new Map<string, Session>();
  private readonly stopping = new WeakMap<Session, Promise<void>>();

  constructor(private readonly changed: () => void) {}

  start(service: Service, script: LaunchScript): void {
    const previous = this.sessions.get(service.id);
    if (isActive(previous)) return;

    const session: Session = { service, script, phase: 'starting' };
    const output = new vscode.EventEmitter<string>();
    const write = (text: string) => output.fire(text.replace(/(?<!\r)\n/g, '\r\n'));
    const requestStop = () => {
      void this.stop(session).catch(() => vscode.window.showErrorMessage(
        '无法停止 ' + service.name + '。可以从脚本列表重试。',
      ));
    };
    this.sessions.set(service.id, session);
    previous?.terminal?.dispose();

    const pty: vscode.Pseudoterminal = {
      onDidWrite: output.event,
      open: () => {
        if (session.phase !== 'starting') return;
        write('> ' + service.manager + ' run ' + script.name + '\n');
        try {
          session.process = new DevProcess(service.directory, service.manager, script.name, {
            output: write,
            address: (address) => {
              if (session.phase !== 'starting' && session.phase !== 'running') return;
              const firstAddress = !session.address;
              session.phase = 'running';
              session.address = address;
              this.changed();
              if (firstAddress && serviceSettings(service).get('openBrowserOnReady', false)) {
                void Promise.resolve(openAddress(address)).then((opened) => {
                  if (!opened) void vscode.window.showWarningMessage('无法打开访问地址。');
                }).catch(() => vscode.window.showWarningMessage('无法打开访问地址。'));
              }
            },
            exit: (result) => {
              this.finish(session, result);
              write('\n' + (session.detail ?? '脚本已停止。') + '\n');
            },
          }, () => {
            if (session.phase !== 'starting') return;
            session.phase = 'running';
            this.changed();
          });
        } catch (error) {
          this.finish(session, { code: null, signal: null, error: error as Error });
          write('\n' + session.detail + '\n');
        }
      },
      close: () => {
        session.terminal = undefined;
        output.dispose();
        requestStop();
        if (!isActive(session) && this.sessions.get(service.id) === session) {
          this.sessions.delete(service.id);
        }
        this.changed();
      },
      handleInput: (input) => {
        if (input === '\u0003') requestStop();
      },
    };

    try {
      session.terminal = vscode.window.createTerminal({ name: service.name, pty });
      session.terminal.show(true);
    } catch (error) {
      output.dispose();
      this.finish(session, { code: null, signal: null, error: error as Error });
    }
    this.changed();
  }

  stop(session: Session): Promise<void> {
    const inProgress = this.stopping.get(session);
    if (inProgress) return inProgress;
    if (!isActive(session)) return Promise.resolve();

    const task = this.stopSession(session).finally(() => this.stopping.delete(session));
    this.stopping.set(session, task);
    return task;
  }

  private async stopSession(session: Session): Promise<void> {
    const previousPhase = session.phase;
    session.phase = 'stopping';
    this.changed();
    try {
      await session.process?.stop();
      // A terminal can be closed before its open callback starts the process.
      if (session.phase === 'stopping') this.finish(session, { code: 0, signal: null });
    } catch (error) {
      if (session.phase === 'stopping') {
        session.phase = previousPhase === 'starting' ? 'running' : previousPhase;
        this.changed();
      }
      throw error;
    }
  }

  async stopAll(): Promise<void> {
    const results = await Promise.allSettled([...this.sessions.values()].map((session) => this.stop(session)));
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length) throw new Error(failed.length + ' 个脚本停止失败。');
  }

  private finish(session: Session, result: ProcessExit): void {
    const stopped = session.phase === 'stopping';
    session.address = undefined;
    session.process = undefined;
    if (stopped) {
      // A stop requested by the user leaves no result worth reporting.
      session.phase = 'idle';
      session.detail = undefined;
    } else if (!result.error && result.code === 0) {
      // One-off scripts such as build or test end on their own. Keep them
      // distinguishable from a script that was never started.
      session.phase = 'finished';
      session.detail = '脚本已完成。';
    } else {
      session.phase = 'failed';
      session.detail = result.error
        ? '启动失败，请检查包管理器和编辑器的 PATH。' + '\n' + result.error.message
        : '脚本异常退出（' + (result.signal ?? '退出码 ' + result.code) + '）。';
    }
    if (session.phase === 'idle' && !session.terminal && this.sessions.get(session.service.id) === session) {
      this.sessions.delete(session.service.id);
    }
    this.changed();
  }
}
