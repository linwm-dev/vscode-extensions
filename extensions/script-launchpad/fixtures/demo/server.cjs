const { createServer } = require('node:http');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');

const fixture = process.env.SCRIPT_LAUNCHPAD_FIXTURE_DIR;
const optionsPath = fixture && join(fixture, 'server-options.json');
const options = optionsPath && existsSync(optionsPath) && readFileSync(optionsPath, 'utf8');
const { port = 0 } = options ? JSON.parse(options) : {};
const marker = randomUUID();
const server = createServer((_request, response) => response.end(marker));

server.listen(port, '127.0.0.1', () => {
  const address = 'http://127.0.0.1:' + server.address().port + '/';
  console.log('  \x1b[32m➜\x1b[0m  Local:   \x1b[36m' + address + '\x1b[0m');
  if (fixture) writeFileSync(join(fixture, 'service.json'), JSON.stringify({ address, marker, pid: process.pid }));
});
