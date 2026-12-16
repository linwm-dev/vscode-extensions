import { deepStrictEqual, equal, match, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { createAddressReader, launchCommand } from '../process';

test('extracts actual Local addresses from chunked, ANSI-colored output', () => {
  const addresses: string[] = [];
  const reader = createAddressReader((address) => addresses.push(address));
  reader.write('Network: http://192.0.2.1:5173/\r\n\u001b[32m  ➜  Lo');
  reader.write('cal\u001b[0m:   \u001b[36mhttp://local');
  equal(addresses.length, 0);
  reader.write('host:5174/\u001b[0m\r\n');
  reader.write('Local: https://[::1]:8443/app');
  reader.end();
  deepStrictEqual(addresses, ['http://localhost:5174/', 'https://[::1]:8443/app']);
});

test('ignores malformed URLs and URLs containing credentials', () => {
  const addresses: string[] = [];
  const reader = createAddressReader((address) => addresses.push(address));
  reader.write('Local: file:///tmp/project\nLocal: http://[oops\n');
  reader.write('Local: http://alice:password@localhost:5173\n');
  reader.end();
  deepStrictEqual(addresses, []);
});

test('uses an explicit Windows shell for cmd shims and separated arguments on POSIX', () => {
  const windows = launchCommand('pnpm', 'dev:preview', 'win32');
  match(windows.file, /\\System32\\cmd\.exe$/i);
  deepStrictEqual(windows.args, ['/d', '/s', '/c', 'pnpm run dev:preview']);
  deepStrictEqual(launchCommand('npm', 'dev:test', 'linux'), { file: 'npm', args: ['run', 'dev:test'] });
  for (const name of ['dev:&calc', 'dev:%PATH%', 'dev:one two', 'dev:one\nwhoami']) {
    throws(() => launchCommand('npm', name, 'win32'));
  }
});
