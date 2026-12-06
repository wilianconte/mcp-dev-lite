import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const TOKEN = 'archive-fixture-only-token';
const ROW = 'quiet-context';
const PREFIX = 'quiet-context-more';
const archivePath = '/logs/context-archives';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-context-archive-'));
  const data = path.join(root, 'data');
  const audit = path.join(root, 'audit.jsonl');
  const state = path.join(data, 'context-archives.json');
  await mkdir(data, { mode: 0o700 });
  const now = Date.now() - 540_000;
  const seed = [ROW, PREFIX].map((context_id, i) => JSON.stringify({
    event: 'mcp.tool_call', version: '1.5.12', context_id, tool: 'read_file',
    timestamp: new Date(now + i).toISOString(), duration_ms: 1,
  })).join('\n') + '\n';
  await writeFile(audit, seed);
  const portServer = net.createServer().listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const { port } = portServer.address();
  await new Promise((resolve, reject) => portServer.close(e => e ? reject(e) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  let child;
  let exited;
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    if (exited) await exited;
  }
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  const get = (url, options = {}) => fetch(origin + url, { redirect: 'manual', signal: AbortSignal.timeout(4000), ...options });
  async function boot() {
    child = spawn(process.execPath, ['dist/server.js'], {
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, HOST: '127.0.0.1', PORT: String(port),
        PUBLIC_URL: origin, MCP_AUTH_TOKEN: TOKEN, MCP_DATA_DIR: data, MCP_AUDIT_LOG_PATH: audit,
        MCP_AUDIT_STDERR: 'false', MCP_REQUIRE_CONTEXT_ID: 'true' }, stdio: 'ignore',
    });
    exited = once(child, 'exit');
    for (let i = 0; i < 100; i++) {
      assert.equal(child.exitCode, null, 'fixture server exited early');
      try { if ((await get('/health')).ok) return; } catch { /* waiting for the local listener */ }
      await delay(50);
    }
    assert.fail('server did not start');
  }
  async function session() {
    const res = await get('/logs/login', { method: 'POST', body: new URLSearchParams({ token: TOKEN }) });
    assert.equal(res.status, 303);
    return res.headers.getSetCookie()[0].split(';', 1)[0];
  }
  const auth = { authorization: `Bearer ${TOKEN}`, accept: 'application/json' };
  const read = (url = archivePath) => get(url, { headers: auth });
  const write = (action, context_id, headers = {}) => get(archivePath, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json', origin, ...headers },
    body: JSON.stringify({ action, context_id }),
  });
  return { root, origin, seed, audit, state, boot, stop, get, read, write, session };
}

async function archived(f) {
  const r = await f.read();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  return (await r.json()).archived;
}

test('archive and restore are exact, durable and leave the existing execution history and audit untouched', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.boot();
  const historyUrl = '/logs/context-executions?context_id=' + ROW;
  const before = await (await f.read(historyUrl)).json();
  assert.equal(before.completed.length, 1);
  assert.deepEqual(await archived(f), []);
  assert.equal((await f.write('archive', ROW)).status, 200);
  const first = await archived(f);
  assert.deepEqual(first.map(row => row.contextId), [ROW]);
  assert.equal(typeof first[0].archivedAtMs, 'number');
  assert.equal((await f.write('archive', ROW)).status, 200);
  assert.deepEqual(await archived(f), first, 'repeat does not change archive time');
  assert.equal((await stat(f.state)).mode & 0o777, 0o600);
  assert.equal(await readFile(f.audit, 'utf8'), f.seed);
  const snapshot = await (await f.read('/logs/api')).json();
  assert.equal(snapshot.transactions.length, 2, 'global executions are not filtered');
  assert.equal(snapshot.contexts.find(row => row.contextId === ROW).totalCalls, 1);
  assert.deepEqual(await (await f.read(historyUrl)).json(), before);
  await f.stop(); await f.boot();
  assert.deepEqual(await archived(f), first);
  assert.equal((await (await f.read('/logs/context-executions?context_id=' + PREFIX)).json()).completed.length, 1);
  assert.deepEqual(await (await f.read(historyUrl)).json(), before);
  assert.equal((await f.write('restore', ROW)).status, 200);
  assert.equal((await f.write('restore', ROW)).status, 200);
  await f.stop(); await f.boot();
  assert.deepEqual(await archived(f), []);
  assert.equal(await readFile(f.audit, 'utf8'), f.seed);
});

test('archive mutation needs an operator session, the configured same origin and exact JSON input', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await f.boot();
  const cookie = await f.session();
  const body = JSON.stringify({ action: 'archive', context_id: ROW });
  const post = headers => f.get(archivePath, { method: 'POST', headers: { accept: 'application/json', ...headers }, body });
  const json = { 'content-type': 'application/json' };
  assert.equal((await post({ ...json, origin: f.origin })).status, 401);
  assert.equal((await post({ ...json, cookie })).status, 403);
  assert.equal((await post({ ...json, cookie, origin: 'https://different.invalid' })).status, 403);
  assert.equal((await post({ ...json, cookie, origin: 'null' })).status, 403);
  assert.equal((await post({ cookie, origin: f.origin, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await f.write('archive', 'sem_contexto')).status, 400);
  assert.equal((await f.write('archive', ' ' + ROW)).status, 400);
  assert.equal((await f.write('archive', 'unknown-context')).status, 404);
  assert.deepEqual(await archived(f), []);
  assert.equal((await post({ ...json, cookie, origin: f.origin })).status, 200);
  assert.deepEqual((await archived(f)).map(r => r.contextId), [ROW]);
});

test('an unavailable data directory is not interpreted as an empty archive', { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  await f.boot();
  assert.equal((await f.write('archive', ROW)).status, 200);
  const original = await archived(f);
  const directory = path.dirname(f.state);
  const offline = directory + '.offline';
  await rename(directory, offline);
  try {
    assert.equal((await f.read()).status, 503);
    assert.equal((await f.write('restore', ROW)).status, 503);
    assert.equal((await f.get('/health')).status, 200);
  } finally {
    await rename(offline, directory);
  }
  assert.deepEqual(await archived(f), original);
});

test('a malformed archive state is not overwritten and does not block the monitor or MCP server', { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  const bad = '{"version":1,"archived":[';
  await writeFile(f.state, bad, { mode: 0o600 });
  await f.boot();
  assert.equal((await f.get('/health')).status, 200);
  assert.equal((await f.read('/logs/api')).status, 200);
  assert.equal((await f.read()).status, 503);
  assert.equal((await f.write('archive', ROW)).status, 503);
  assert.equal(await readFile(f.state, 'utf8'), bad);
  assert.equal(await readFile(f.audit, 'utf8'), f.seed);
});

test('archive flags survive loss of retained history and restore does not recreate it', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await f.boot();
  assert.equal((await f.write('archive', ROW)).status, 200);
  const flag = await archived(f);
  await f.stop();
  await writeFile(f.audit, '');
  await f.boot();
  assert.deepEqual(await archived(f), flag);
  const history = () => f.read('/logs/context-executions?context_id=' + ROW).then(res => res.json());
  assert.deepEqual(await history(), { running: [], completed: [] });
  assert.equal((await f.write('restore', ROW)).status, 200);
  assert.deepEqual(await archived(f), []);
  assert.deepEqual(await history(), { running: [], completed: [] });
  assert.equal((await f.write('archive', ROW)).status, 404);
});

test('an admitted MCP call blocks a new archive and later calls run without clearing the flag', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await f.boot();
  let sessionId;
  const mcp = async (method, params, id) => {
    const response = await f.get('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'x-mcp-context-id': ROW,
        ...(sessionId ? { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
    });
    const content = await response.text();
    return { response, result: content && JSON.parse(content.startsWith('{') ? content :
      content.split('\n').find(line => line.startsWith('data: ')).slice(6)).result };
  };
  const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'archive-fixture', version: '1' } }, 1);
  assert.equal(init.response.status, 200);
  sessionId = init.response.headers.get('mcp-session-id');
  assert.ok(sessionId);
  assert.equal((await mcp('notifications/initialized')).response.status, 202);
  const pending = mcp('tools/call', { name: 'run_command', arguments: {
    command: 'while [ ! -f release ]; do sleep 0.05; done; printf archive-fixture-ok',
    cwd: f.root, timeout_ms: 3000, context_id: ROW,
  } }, 2);
  try {
    let running = [];
    for (let i = 0; i < 40 && running.length === 0; i++) {
      const history = await f.read('/logs/context-executions?context_id=' + ROW);
      running = (await history.json()).running;
      if (!running.length) await delay(25);
    }
    assert.deepEqual(running.map(row => row.tool), ['run_command']);
    assert.equal((await f.write('archive', ROW)).status, 409);
    assert.deepEqual(await archived(f), []);
  } finally {
    await writeFile(path.join(f.root, 'release'), '');
    await pending;
  }
  assert.match((await pending).result.content[0].text, /exit_code: 0/);
  assert.equal((await f.write('archive', ROW)).status, 200);
  const flag = await archived(f);
  const next = await mcp('tools/call', { name: 'run_command', arguments: {
    command: 'printf archive-fixture-next', cwd: f.root, context_id: ROW,
  } }, 3);
  assert.match(next.result.content[0].text, /archive-fixture-next/);
  assert.deepEqual(await archived(f), flag);
  const snapshot = await (await f.read('/logs/api')).json();
  assert.ok(snapshot.transactions.some(row => row.contextId === ROW && row.requestId === 3 && row.status === 'ok'));
});
