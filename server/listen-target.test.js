const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { parseListenTarget, removeStaleSocket } = require('./listen-target');

test('PORT accepts a port number, a Windows named pipe or a socket path (#199)', () => {
  assert.deepEqual(parseListenTarget(undefined, 3000), { listen: 3000, path: null });
  assert.deepEqual(parseListenTarget('', 3000), { listen: 3000, path: null });
  assert.deepEqual(parseListenTarget('6767'), { listen: 6767, path: null });
  assert.deepEqual(parseListenTarget(' 6767 '), { listen: 6767, path: null });
  assert.deepEqual(parseListenTarget('0'), { listen: 0, path: null });
  const pipe = '\\\\.\\pipe\\5761c588-67ef-4781-bf50-46414c6ac18b'; // as iisnode passes it
  assert.deepEqual(parseListenTarget(pipe), { listen: pipe, path: pipe });
  assert.equal(parseListenTarget('\\\\?\\pipe\\kept').path, '\\\\?\\pipe\\kept');
  assert.equal(parseListenTarget('/run/kept/kept.sock').path, '/run/kept/kept.sock');
  assert.equal(parseListenTarget('./kept.sock').path, './kept.sock');
});

test('a mistyped PORT is refused instead of becoming a socket file', () => {
  for (const value of ['67o7', 'abc', 'kept.sock', '6767a', '-1'])
    assert.throws(() => parseListenTarget(value), /isn't a port number/, value);
  assert.throws(() => parseListenTarget('70000'), /out of range/);
});

test('only a leftover socket is removed before listening, never another file', () => {
  const removed = [];
  const fake = kind => ({ stat: () => ({ isSocket: () => kind === 'socket' }), unlink: file => removed.push(file) });
  assert.equal(removeStaleSocket({ listen: 6767, path: null }, fake('socket')), false);
  assert.equal(removeStaleSocket({ listen: '\\\\.\\pipe\\kept', path: '\\\\.\\pipe\\kept' }, fake('socket')), false);
  assert.equal(removeStaleSocket({ listen: '/tmp/none', path: '/tmp/none' }, { stat: () => { throw new Error('ENOENT'); }, unlink: () => assert.fail() }), false);
  assert.equal(removeStaleSocket({ listen: '/tmp/kept.sock', path: '/tmp/kept.sock' }, fake('socket')), true);
  assert.deepEqual(removed, ['/tmp/kept.sock']);
  assert.throws(() => removeStaleSocket({ listen: '/tmp/notes.txt', path: '/tmp/notes.txt' }, fake('file')), /isn't a socket/);
});

function startServer(directory, port) {
  const child = spawn(process.execPath, ['server/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: port, DATA_DIR: directory, SQLITE_PATH: path.join(directory, 'test.sqlite'),
      UPLOAD_DIR: path.join(directory, 'uploads'), ATTACHMENT_DIR: path.join(directory, 'attachments'),
      TAKEOUT_TMP_DIR: path.join(directory, 'imports'), KEPT_TEST_MODE: '1', BASE_URL: 'http://kept.test' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  return { child, exited, get output() { return output; } };
}

function request(socketPath, method, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: urlPath, headers: { 'Content-Type': 'application/json' } }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

async function waitForSocket(socketPath, server) {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { return await request(socketPath, 'GET', '/api/setup/status'); } catch {}
    if (server.child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Server did not start on the socket: ' + server.output);
}

test('the server runs on a Unix socket, and remote MCP explains why it is unavailable', { skip: process.platform === 'win32' }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'kept-sock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const socketPath = path.join(directory, 'kept.sock');
  let server = startServer(directory, socketPath);
  t.after(() => server.child.kill('SIGKILL'));
  const status = await waitForSocket(socketPath, server);
  assert.equal(status.status, 200);
  assert.match(server.output, /listening on .*kept\.sock/);
  const mcp = await request(socketPath, 'POST', '/mcp');
  assert.equal(mcp.status, 503);
  assert.match(JSON.parse(mcp.body).error_description, /named pipe or socket/);

  // A crash leaves the socket file behind; the next start must still listen.
  server.child.kill('SIGKILL');
  await server.exited;
  server = startServer(directory, socketPath);
  assert.equal((await waitForSocket(socketPath, server)).status, 200);
  server.child.kill('SIGTERM');
  await server.exited;
});

test('the server refuses a mistyped PORT, and a path that is an ordinary file', { skip: process.platform === 'win32' }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'kept-port-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const typo = startServer(directory, '67o7');
  assert.notEqual(await typo.exited, 0);
  assert.match(typo.output, /PORT "67o7" isn't a port number/);
  const file = path.join(directory, 'notes.txt');
  writeFileSync(file, 'keep me');
  const occupied = startServer(directory, file);
  assert.notEqual(await occupied.exited, 0);
  assert.match(occupied.output, /isn't a socket/);
  assert.equal(require('node:fs').readFileSync(file, 'utf8'), 'keep me');
});
