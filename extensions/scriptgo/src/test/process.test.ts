import { deepStrictEqual, equal, match, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { addressScore, browserCommand, createAddressReader, launchCommand, type AddressKind } from '../process';

const collect = () => {
  const addresses: Array<[string, AddressKind]> = [];
  const reader = createAddressReader((address, kind) => addresses.push([address, kind]));
  return { addresses, reader };
};

test('extracts Local and Network addresses from chunked, ANSI-colored output', () => {
  const { addresses, reader } = collect();
  reader.write('Network: http://192.0.2.1:5173/\r\n\u001b[32m  ➜  Lo');
  reader.write('cal\u001b[0m:   \u001b[36mhttp://local');
  equal(addresses.length, 1);
  reader.write('host:5174/\u001b[0m\r\n');
  reader.write('Local: https://[::1]:8443/app');
  reader.end();
  deepStrictEqual(addresses, [
    ['http://192.0.2.1:5173/', 'network'],
    ['http://localhost:5174/', 'local'],
    ['https://[::1]:8443/app', 'local'],
  ]);
});

test('ignores malformed URLs and URLs containing credentials', () => {
  const { addresses, reader } = collect();
  reader.write('Local: file:///tmp/project\nLocal: http://[oops\n');
  reader.write('Local: http://alice:password@localhost:5173\n');
  reader.end();
  deepStrictEqual(addresses, []);
});

test('reads webpack and Create React App labels and normalizes wildcard hosts', () => {
  const { addresses, reader } = collect();
  reader.write('<i> [webpack-dev-server] Loopback: http://localhost:8080/, http://[::1]:8080/\n');
  reader.write('<i> [webpack-dev-server] On Your Network (IPv4): http://10.0.0.2:8080/\n');
  reader.write('  On Your Network:  http://192.168.1.5:3000\n');
  reader.write('  ➜  Local:   http://0.0.0.0:5173/\n');
  reader.end();
  deepStrictEqual(addresses, [
    ['http://localhost:8080/', 'local'],
    ['http://10.0.0.2:8080/', 'network'],
    ['http://192.168.1.5:3000/', 'network'],
    ['http://localhost:5173/', 'local'],
  ]);
});

test('reports loopback URLs mentioned in free text as fallbacks', () => {
  const { addresses, reader } = collect();
  reader.write('** Angular Live Development Server is listening on localhost:4200, ');
  reader.write('open your browser on http://localhost:4200/ **\n');
  reader.write('Server ready at http://127.0.0.1:3000.\n');
  reader.write('Docs: https://vitejs.dev/guide/ and http://192.0.2.1:8080/\n');
  reader.end();
  deepStrictEqual(addresses, [['http://localhost:4200/', 'fallback'], ['http://127.0.0.1:3000/', 'fallback']]);
});

test('ranks LAN addresses first by default and loopback first when asked', () => {
  const lan = addressScore('http://192.168.1.5:5173/', 'network', true);
  const office = addressScore('http://10.1.2.3:5173/', 'network', true);
  const virtual = addressScore('http://172.20.0.1:5173/', 'network', true);
  const local = addressScore('http://localhost:5173/', 'local', true);
  const fallback = addressScore('http://localhost:5173/', 'fallback', true);
  ok(lan > office && office > virtual && virtual > local && local > fallback);
  ok(addressScore('http://localhost:5173/', 'local', false) > addressScore('http://192.168.1.5:5173/', 'network', false));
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

test('opens only plain http(s) addresses in the system browser without a shell', () => {
  deepStrictEqual(browserCommand('http://192.168.1.23:3050/a?x=1&y=2', 'win32'),
    ['rundll32.exe', ['url.dll,FileProtocolHandler', 'http://192.168.1.23:3050/a?x=1&y=2']]);
  deepStrictEqual(browserCommand('https://localhost:5173/', 'darwin'), ['open', ['https://localhost:5173/']]);
  deepStrictEqual(browserCommand('http://localhost:3000/', 'linux'), ['xdg-open', ['http://localhost:3000/']]);
  equal(browserCommand('file:///etc/passwd', 'win32'), undefined);
  equal(browserCommand('http://user:secret@localhost:3000/', 'win32'), undefined);
  equal(browserCommand('not a url', 'win32'), undefined);
});
