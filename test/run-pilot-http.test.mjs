import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { openRunStore } from '../dist/run-pilot.js';

const password = 'synthetic-approval-only';
const token = 'synthetic-static-not-for-pilot';
const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function portOnLoopback() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function oauth(base, name) {
  const redirect = 'http://127.0.0.1/callback';
  const registered = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
  assert.equal(registered.status, 201);
  const client = await registered.json();
  const verifier = randomUUID() + randomUUID();
  const qs = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'test-only' });
  const pending = await fetch(`${base}/authorize?${qs}`);
  const approval = (await pending.text()).match(/name="pending_id" value="([^"]+)"/)?.[1];
  assert.ok(approval);
  const approved = await fetch(`${base}/oauth/approve`, { method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ pending_id: approval, password }) });
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get('location')).searchParams.get('code');
  const access = await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code',
    client_id: client.client_id, code, code_verifier: verifier, redirect_uri: redirect }) });
  assert.equal(access.status, 200);
  return { clientId: client.client_id, token: (await access.json()).access_token };
}

async function post(base, auth, method, params, session) {
  const rpc = { jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: randomUUID() }), method, params };
  const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${auth}`,
    'content-type': 'application/json', accept: 'application/json, text/event-stream',
    ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' } : {}),
  }, body: JSON.stringify(rpc) });
  const text = (await response.text()).trim();
  const data = text.startsWith('{') ? text : text.split(/\r?\n/).find((l) => l.startsWith('data:'))?.slice(5).trim();
  return { status: response.status, session: response.headers.get('mcp-session-id'), body: data ? JSON.parse(data) : null };
}

test('instância isolada do piloto aceita OAuth sem header custom, mas não ferramentas genéricas nem outra identidade', { timeout: 20_000 }, async (t) => {
  const port = await portOnLoopback();
  const base = `http://127.0.0.1:${port}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-run-http-'));
  const startServer = () => {
    const proc = spawn(process.execPath, ['dist/server.js'], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: base,
      MCP_RUN_PILOT_DATA_DIR: dir, MCP_AUTH_TOKEN: token, OAUTH_APPROVAL_PASSWORD: password, MCP_AUDIT_STDERR: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
    proc.stdout.resume(); proc.stderr.resume();
    return proc;
  };
  let child = startServer();
  const stopServer = async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'close'); }
  };
  t.after(async () => {
    await stopServer();
    await rm(dir, { recursive: true, force: true });
  });
  const waitHealth = async () => {
    for (let i = 0; i < 80; i++) {
      try { return await (await fetch(`${base}/health`)).json(); } catch { await wait(25); }
    }
  };
  const health = await waitHealth();
  assert.equal(health?.mode, 'run-pilot');
  assert.equal((await post(base, token, 'initialize', init)).status, 401);
  const writer = await oauth(base, 'writer');
  const other = await oauth(base, 'other');
  const connectorToMonitor = await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${writer.token}` } });
  assert.equal(connectorToMonitor.status, 401);
  const operatorLogin = await fetch(`${base}/logs/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ token }) });
  assert.equal(operatorLogin.status, 303);
  const monitorCookie = operatorLogin.headers.get('set-cookie')?.split(';')[0];
  assert.ok(monitorCookie);
  assert.equal((await fetch(`${base}/logs/api`, { headers: { cookie: monitorCookie } })).status, 200);
  const initA = await post(base, writer.token, 'initialize', init);
  const initB = await post(base, other.token, 'initialize', init);
  assert.equal(initA.status, 200); assert.equal(initB.status, 200);
  assert.equal(initA.body.result.serverInfo.version, health.version);
  assert.ok(initA.session && initB.session);
  await post(base, writer.token, 'notifications/initialized', {}, initA.session);
  await post(base, other.token, 'notifications/initialized', {}, initB.session);
  const listed = await post(base, writer.token, 'tools/list', {}, initA.session);
  assert.deepEqual(listed.body.result.tools.map((v) => v.name).sort(), ['finish_run', 'list_plan_modules', 'start_run']);
  const store = openRunStore(path.join(dir, 'runs.sqlite'));
  t.after(() => store.close());
  const id = randomUUID();
  store.reserve({ runId: id, taskId: 'listar', bindingId: 'cccc-epoch-1', chatUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab', writer: writer.clientId,
    deadlineMs: Date.now() + 60_000 }, () => ({ sha256: 'a'.repeat(64), modules: ['catalog-private-synthetic-name'] }));
  const call = (name, args, identity = writer, session = initA.session) => post(base, identity.token, 'tools/call', { name, arguments: args }, session);
  for (const name of ['write_file', 'run_command', 'verify_run', 'get_run']) {
    const denied = await call(name, {}); assert.ok(denied.body?.error || denied.body?.result?.isError, name);
  }
  assert.equal((await call('start_run', { run_id: id }, other, initA.session)).status, 403);
  for (const method of ['GET', 'DELETE']) {
    const crossSession = await fetch(`${base}/mcp`, { method, headers: { authorization: `Bearer ${other.token}`, 'mcp-session-id': initA.session } });
    assert.equal(crossSession.status, 403);
  }
  assert.equal((await call('start_run', { run_id: id }, other, initB.session)).body.result.isError, true);
  assert.equal((await call('start_run', { run_id: randomUUID() })).body.result.isError, true);
  const start = await call('start_run', { run_id: id }); assert.equal(start.body.result.isError, undefined);
  const listings = await Promise.all([call('list_plan_modules', { run_id: id }), call('list_plan_modules', { run_id: id })]);
  const [data, repeated] = listings.map((r) => JSON.parse(r.body.result.content[0].text));
  assert.deepEqual(data, repeated);
  assert.deepEqual(data.modules, ['catalog-private-synthetic-name']);
  const finishArgs = { run_id: id, result: { status: 'ok', readReceipt: data.receipt, modules: data.modules } };
  const finished = await call('finish_run', finishArgs);
  assert.equal(finished.body.result.isError, undefined);
  await stopServer();
  child = startServer();
  assert.deepEqual(await waitHealth(), health);
  const reconnected = await post(base, writer.token, 'initialize', init);
  assert.ok(reconnected.session && reconnected.session !== initA.session);
  await post(base, writer.token, 'notifications/initialized', {}, reconnected.session);
  const retried = await call('finish_run', finishArgs, writer, reconnected.session);
  assert.deepEqual(retried.body.result.content, finished.body.result.content);
  assert.throws(() => store.verify(id), /DELIVERY_NOT_CONFIRMED/);
  store.recordDelivery(id, 'confirmed', 'cccc-fixture');
  const cliWithInput = (input, ...args) => JSON.parse(execFileSync(process.execPath, ['dist/run-pilot-cli.js', ...args], {
    input, encoding: 'utf8', env: { ...process.env, MCP_RUN_PILOT_DATA_DIR: dir },
  }));
  const cli = (...args) => cliWithInput(undefined, ...args);
  assert.ok(cli('clients').some((c) => c.clientId === writer.clientId));
  assert.equal(cli('active').runId, id);
  assert.equal(cli('wait', id, '2').validation, 'accepted');
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const report = cli('kpis', today, tomorrow);
  assert.equal(report.byVersion[0].rates.acceptedPerRun, 1);
  assert.equal(report.byVersion[0].sampleReady, false);
  cli('release', id, 'operator_reconciled');
  const nextId = randomUUID();
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const reserveArgs = ['reserve', nextId, 'outra-tentativa', 'cccc-epoch-2', store.status(id).chatUrl, writer.clientId, deadline, '--catalog-stdin'];
  const catalog = JSON.stringify({ schema_version: 1, modules: [{ id: 'api' }], initiatives: [{ module: 'api', status: 'EXECUTING' }] });
  const next = cliWithInput(catalog, ...reserveArgs);
  assert.equal(next.runId, nextId);
  assert.deepEqual(cliWithInput('', ...reserveArgs), next, 'repetição da reserva não relê fonte nem altera prazo');
  assert.notEqual(next.runId, id);
  assert.equal(cli('active').runId, next.runId);
  const submittedStart = await call('start_run', { run_id: nextId }, writer, reconnected.session);
  assert.equal(submittedStart.body.result.isError, undefined);
  const nextList = await call('list_plan_modules', { run_id: nextId }, writer, reconnected.session);
  assert.deepEqual(JSON.parse(nextList.body.result.content[0].text).modules, ['api']);
  assert.equal(JSON.parse(nextList.body.result.content[0].text).snapshotSha256, createHash('sha256').update(catalog).digest('hex'));
  const audit = await readFile(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.match(audit, /finish_run/); assert.doesNotMatch(audit, /catalog-private-synthetic-name|synthetic-static-not-for-pilot/);
});

test('mesmo endpoint mantém catálogo normal e isola o cliente OAuth durante uma tentativa', { timeout: 20_000 }, async (t) => {
  const port = await portOnLoopback();
  const base = `http://127.0.0.1:${port}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-run-shared-'));
  const normal = path.join(dir, 'normal'), pilot = path.join(dir, 'pilot');
  const child = spawn(process.execPath, ['dist/server.js'], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: base,
    MCP_DATA_DIR: normal, MCP_AUDIT_LOG_PATH: path.join(normal, 'audit.jsonl'), MCP_RUN_PILOT_DATA_DIR: pilot, MCP_RUN_PILOT_SHARED: 'true',
    MCP_AUTH_TOKEN: token, OAUTH_APPROVAL_PASSWORD: password, MCP_AUDIT_STDERR: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'close'); }
    await rm(dir, { recursive: true, force: true });
  });
  let health;
  for (let i = 0; i < 80; i++) {
    try { health = await (await fetch(`${base}/health`)).json(); break; } catch { await wait(25); }
  }
  assert.equal(health?.mode, 'run-pilot-shared');
  const writer = await oauth(base, 'writer');
  const other = await oauth(base, 'other');
  const context = async (value) => {
    const r = await post(base, value, 'initialize', init);
    assert.ok(r.session);
    await post(base, value, 'notifications/initialized', {}, r.session);
    return (method, params) => post(base, value, method, params, r.session);
  };
  const call = await context(writer.token);
  const alt = await context(other.token);
  const staticCall = await context(token);
  const names = async (rpc) => new Set((await rpc('tools/list', {})).body.result.tools.map((v) => v.name));
  const want = ['start_run', 'list_plan_modules', 'finish_run'];
  const listed = await names(call);
  assert.equal(listed.size, 21);
  assert.ok(want.every((name) => listed.has(name)));
  assert.equal((await names(staticCall)).size, 18);
  assert.equal((await names(staticCall)).has('start_run'), false);

  // OAuth do conector não deve dar acesso ao painel; o login do operador continua.
  const monitor = await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${writer.token}` } });
  assert.equal(monitor.status, 401);
  const operator = await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(operator.status, 200);
  const id = randomUUID();
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const cli = (input, ...args) => JSON.parse(execFileSync(process.execPath, ['dist/run-pilot-cli.js', ...args], { input,
    encoding: 'utf8', env: { ...process.env, MCP_RUN_PILOT_DATA_DIR: pilot, MCP_DATA_DIR: normal, MCP_RUN_PILOT_SHARED: 'true' } }));
  const catalog = JSON.stringify({ schema_version: 1, modules: [{ id: 'api' }], initiatives: [{ module: 'api', status: 'EXECUTING' }] });
  cli(catalog, 'reserve', id, 'listar', 'cccc-epoch-1',
    'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab', writer.clientId, deadline, '--catalog-stdin');
  const tool = (rpc, name, args) => rpc('tools/call', { name, arguments: args });
  assert.equal((await tool(alt, 'start_run', { run_id: id })).body.result.isError, true);
  assert.equal((await tool(call, 'start_run', { run_id: id })).body.result.isError, undefined);
  const readArgs = { path: dir };
  assert.equal((await tool(call, 'list_directory', readArgs)).body.result.isError, true);
  assert.equal((await tool(alt, 'list_directory', readArgs)).body.result.isError, undefined);
  assert.equal((await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${writer.token}` } })).status, 401);
  cli(undefined, 'release', id, 'operator_reconciled');
  assert.equal((await tool(call, 'list_directory', readArgs)).body.result.isError, undefined);
});
