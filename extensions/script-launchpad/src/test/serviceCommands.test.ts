import { deepStrictEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { commandsForService, isServiceCommand } from '../serviceCommands';

test('makes commands available only in states that can execute them', () => {
  deepStrictEqual(commandsForService(undefined, true), ['start', 'switchEnvironment']);
  deepStrictEqual(commandsForService({ phase: 'starting', terminal: true }, true), ['stop', 'showTerminal']);
  deepStrictEqual(commandsForService({ phase: 'running', terminal: true }, true), ['restart', 'stop', 'showTerminal']);
  deepStrictEqual(commandsForService({ phase: 'running', address: 'http://localhost:5173/', terminal: true }, true),
    ['restart', 'stop', 'open', 'copy', 'showTerminal']);
  deepStrictEqual(commandsForService({ phase: 'stopping', address: 'http://localhost:5173/', terminal: true }, true),
    ['showTerminal']);
  deepStrictEqual(commandsForService({ phase: 'failed', terminal: true }, true),
    ['start', 'switchEnvironment', 'restart', 'showTerminal']);
  deepStrictEqual(commandsForService({ phase: 'finished', terminal: true }, true),
    ['start', 'switchEnvironment', 'showTerminal']);
});

test('keeps controls for a live service after its launch script is removed', () => {
  deepStrictEqual(commandsForService({ phase: 'running', address: 'http://localhost:5173/', terminal: true }, false),
    ['stop', 'open', 'copy', 'showTerminal']);
  deepStrictEqual(commandsForService(undefined, false), []);
  equal(isServiceCommand('restart'), true);
  equal(isServiceCommand('refresh'), false);
  equal(isServiceCommand('workbench.action.reloadWindow'), false);
});
