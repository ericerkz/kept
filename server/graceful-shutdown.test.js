const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { once } = require('node:events');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

// Containers stop Kept with SIGTERM, and Node as PID 1 ignores it unless it is
// handled; the runtime then waited and killed Kept mid-request (#241).
async function startServer() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kept-shutdown-'));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  let output = '';
  const child = spawn(process.execPath, ['server/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), DATA_DIR: directory, SQLITE_PATH: path.join(directory, 'kept.sqlite'),
      UPLOAD_DIR: path.join(directory, 'uploads'), ATTACHMENT_DIR: path.join(directory, 'attachments'),
      TAKEOUT_TMP_DIR: path.join(directory, 'imports'), KEPT_TEST_MODE: '1', BASE_URL: origin },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  for (let attempt = 0; attempt < 150; attempt++) {
    try { if ((await fetch(origin + '/api/setup/status')).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return { child, origin, directory, output: () => output };
}

test('SIGTERM closes connections and the database, then exits cleanly and quickly', async () => {
  const server = await startServer();
  try {
    // An idle keep-alive connection and a live-update socket must not hold the server open.
    const agent = new http.Agent({ keepAlive: true });
    await new Promise((resolve, reject) => http.get(server.origin + '/api/setup/status', { agent }, response => {
      response.resume(); response.on('end', resolve);
    }).on('error', reject));
    const socket = new WebSocket(server.origin.replace('http', 'ws') + '/api/realtime');
    await once(socket, 'open');
    const socketClosed = once(socket, 'close');

    const started = Date.now();
    const exited = once(server.child, 'exit');
    server.child.kill('SIGTERM');
    const [code, signal] = await exited;
    const elapsed = Date.now() - started;

    assert.equal(signal, null, 'exited by itself rather than being killed');
    assert.equal(code, 0, server.output());
    assert.ok(elapsed < 3000, `exited in ${elapsed} ms`);
    const [closeCode] = await socketClosed;
    assert.ok([1001, 1006].includes(closeCode), `live updates closed with ${closeCode}`);
    assert.match(server.output(), /SIGTERM received; finishing requests in progress and closing the database\./);
    assert.doesNotMatch(server.output(), /Could not close the database cleanly|Shutdown took too long/);
    agent.destroy();
  } finally {
    if (server.child.exitCode === null) server.child.kill('SIGKILL');
    await rm(server.directory, { recursive: true, force: true });
  }
});

test('a second signal exits at once', async () => {
  const server = await startServer();
  try {
    // A request that never finishes keeps the first shutdown waiting.
    const hanging = net.connect(new URL(server.origin).port, '127.0.0.1');
    await once(hanging, 'connect');
    hanging.write('POST /api/setup/status HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\npartial');
    await new Promise(resolve => setTimeout(resolve, 200));
    const exited = once(server.child, 'exit');
    server.child.kill('SIGINT');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(server.child.exitCode, null, 'still finishing the open request');
    const started = Date.now();
    server.child.kill('SIGINT');
    const [code] = await exited;
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 1000);
    assert.match(server.output(), /SIGINT received again; exiting now\./);
    hanging.destroy();
  } finally {
    if (server.child.exitCode === null) server.child.kill('SIGKILL');
    await rm(server.directory, { recursive: true, force: true });
  }
});

test('a request that never finishes is cut off after the grace period, before the deadline', async () => {
  const server = await startServer();
  try {
    const hanging = net.connect(new URL(server.origin).port, '127.0.0.1');
    await once(hanging, 'connect');
    hanging.write('POST /api/setup/status HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\npartial');
    hanging.on('error', () => {});
    await new Promise(resolve => setTimeout(resolve, 200));
    const started = Date.now();
    const exited = once(server.child, 'exit');
    server.child.kill('SIGTERM');
    const [code, signal] = await exited;
    const elapsed = Date.now() - started;
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.ok(elapsed >= 4500 && elapsed < 7500, `exited in ${elapsed} ms`);
    assert.doesNotMatch(server.output(), /Shutdown took too long/);
    hanging.destroy();
  } finally {
    if (server.child.exitCode === null) server.child.kill('SIGKILL');
    await rm(server.directory, { recursive: true, force: true });
  }
});
