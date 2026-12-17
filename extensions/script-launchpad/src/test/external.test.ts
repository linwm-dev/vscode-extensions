import { deepStrictEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import {
  matchExternalRuns, matchScore, parseLsof, parseNetstat, parsePs, parseSs, parseWindowsProcesses,
  scriptPatterns, type ExternalTarget,
} from '../external';

const app = 'E:\\开发目录\\homgar-monitor-client';
const target: ExternalTarget = {
  id: 'app',
  directory: app,
  preferNetwork: false,
  scripts: [
    { name: 'dev', command: 'vite --mode dev' },
    { name: 'dev:test', command: 'vite --mode test' },
    { name: 'preview', command: 'vite preview' },
    { name: 'build', command: 'vue-tsc --noEmit && vite build' },
  ],
};
const lan = () => '192.168.1.23';

test('reads the program and arguments of each command in a script', () => {
  deepStrictEqual(scriptPatterns('cross-env NODE_ENV=dev vite --mode test && echo ok', 'linux'), [
    { program: 'vite', args: ['--mode', 'test'] },
    { program: 'echo', args: ['ok'] },
  ]);
  deepStrictEqual(scriptPatterns('pnpm run dev:base', 'linux'), []);
  equal(matchScore('vite --mode test', ['node E:\\app\\node_modules\\vite\\bin\\vite.js --mode test'], 'win32'), 3);
  equal(matchScore('vite --mode test', ['node E:\\app\\node_modules\\vite\\bin\\vite.js'], 'win32'), undefined);
  equal(matchScore('node server.js', ['node /srv/app/server.js'], 'linux'), 2);
});

test('parses listening sockets from netstat, lsof and ss', () => {
  deepStrictEqual(parseNetstat([
    '  TCP    0.0.0.0:3050           0.0.0.0:0              LISTENING       4120',
    '  TCP    127.0.0.1:3050         127.0.0.1:52011        ESTABLISHED     4120',
    '  TCP    [::1]:5173             [::]:0                 侦听            77',
    '  UDP    0.0.0.0:5353           *:*                                    900',
  ].join('\r\n')), [{ pid: 4120, host: '0.0.0.0', port: 3050 }, { pid: 77, host: '::1', port: 5173 }]);
  deepStrictEqual(parseLsof('p501\nn*:5173\nn[::1]:5173\np9\nn127.0.0.1:8080\n'), [
    { pid: 501, host: '*', port: 5173 }, { pid: 501, host: '::1', port: 5173 }, { pid: 9, host: '127.0.0.1', port: 8080 },
  ]);
  deepStrictEqual(parseSs('LISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:(("node",pid=42,fd=20))\n'),
    [{ pid: 42, host: '0.0.0.0', port: 3000 }]);
  deepStrictEqual(parsePs('  10     1 /bin/zsh\n  11    10 node vite.js --mode dev\n'), [
    { pid: 10, ppid: 1, command: '/bin/zsh' }, { pid: 11, ppid: 10, command: 'node vite.js --mode dev' },
  ]);
  deepStrictEqual(parseWindowsProcesses('{"ProcessId":4,"ParentProcessId":0,"CommandLine":null}'),
    [{ pid: 4, ppid: 0, command: '' }]);
});

test('reports a dev server started in another terminal with its script and address', () => {
  const processes = [
    { pid: 1, ppid: 0, command: 'C:\\Windows\\System32\\cmd.exe' },
    { pid: 2, ppid: 1, command: 'node C:\\pnpm\\pnpm.cjs dev:test' },
    { pid: 3, ppid: 2, command: 'node "E:\\开发目录\\homgar-monitor-client\\node_modules\\.bin\\..\\vite\\bin\\vite.js" --mode test' },
    { pid: 4, ppid: 3, command: 'E:\\开发目录\\homgar-monitor-client\\node_modules\\@esbuild\\win32-x64\\esbuild.exe --service' },
    // tsserver points into the package as well but listens on nothing.
    { pid: 5, ppid: 0, command: 'node E:\\开发目录\\homgar-monitor-client\\node_modules\\typescript\\lib\\tsserver.js' },
  ];
  const listeners = [{ pid: 3, host: '0.0.0.0', port: 3051 }];
  deepStrictEqual(matchExternalRuns([target], processes, listeners, [], 'win32', lan), [{
    serviceId: 'app', scriptName: 'dev:test', pid: 3, pids: [4, 3], port: 3051, address: 'http://localhost:3051/',
  }]);
  equal(matchExternalRuns([{ ...target, preferNetwork: true }], processes, listeners, [], 'win32', lan)[0].address,
    'http://192.168.1.23:3051/');
});

test('skips the extension own trees, their ancestors and unmatched programs', () => {
  const processes = [
    { pid: 20, ppid: 0, command: 'code --folder E:\\开发目录\\homgar-monitor-client' },
    { pid: 21, ppid: 20, command: 'extension host' },
    { pid: 30, ppid: 0, command: 'node E:\\开发目录\\homgar-monitor-client\\node_modules\\vite\\bin\\vite.js --mode dev' },
    { pid: 40, ppid: 0, command: 'node E:\\开发目录\\homgar-monitor-client\\node_modules\\serve\\bin\\serve.js' },
  ];
  const listeners = [{ pid: 20, host: '127.0.0.1', port: 9000 }, { pid: 30, host: '::1', port: 3050 },
    { pid: 40, host: '0.0.0.0', port: 8080 }];
  deepStrictEqual(matchExternalRuns([target], processes, listeners, [21, 30], 'win32', lan), []);
});

test('lets the most specific package of a monorepo claim a run', () => {
  const root: ExternalTarget = { id: 'root', directory: '/repo', preferNetwork: false, scripts: [{ name: 'dev', command: 'vite' }] };
  const web: ExternalTarget = { id: 'web', directory: '/repo/apps/web', preferNetwork: false, scripts: [{ name: 'dev', command: 'vite' }] };
  const runs = matchExternalRuns([root, web], [{ pid: 7, ppid: 1, command: 'node /repo/apps/web/node_modules/vite/bin/vite.js' }],
    [{ pid: 7, host: '*', port: 5173 }], [], 'linux', lan);
  deepStrictEqual(runs.map((run) => [run.serviceId, run.scriptName, run.address]), [['web', 'dev', 'http://localhost:5173/']]);
});

test('uses the working directory of a listener when its command line has no path', () => {
  const server: ExternalTarget = { id: 'api', directory: '/srv/api', preferNetwork: false, scripts: [{ name: 'start', command: 'node server.js' }] };
  const runs = matchExternalRuns([server], [{ pid: 9, ppid: 1, command: 'node server.js' }],
    [{ pid: 9, host: '127.0.0.1', port: 4000 }], [], 'linux', lan, new Map([[9, '/srv/api']]));
  deepStrictEqual(runs.map((run) => [run.scriptName, run.address]), [['start', 'http://localhost:4000/']]);
});
