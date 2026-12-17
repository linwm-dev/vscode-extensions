// Commands a script row can offer. Picking another script is not one of them:
// every script already has its own row.
const serviceCommands = [
  'start', 'restart', 'stop', 'open', 'copy', 'showTerminal',
] as const;

export type ServiceCommand = typeof serviceCommands[number];

export const isServiceCommand = (name: string): name is ServiceCommand =>
  serviceCommands.some((command) => command === name);

interface CommandContext {
  phase?: Session['phase'];
  address?: string;
  terminal?: unknown;
}

export const commandsForService = (session: CommandContext | undefined, listed: boolean): ServiceCommand[] => {
  const phase = session?.phase ?? 'idle';
  const commands: ServiceCommand[] = [];
  if (listed && (phase === 'idle' || phase === 'failed' || phase === 'finished')) commands.push('start');
  if (listed && (phase === 'running' || phase === 'failed')) commands.push('restart');
  if (phase === 'starting' || phase === 'running') commands.push('stop');
  if (phase === 'running' && session?.address) commands.push('open', 'copy');
  if (session?.terminal) commands.push('showTerminal');
  return commands;
};
import type { Session } from './runner';

