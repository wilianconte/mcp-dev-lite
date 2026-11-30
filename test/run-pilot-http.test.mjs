import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
    const proc = spawn(process.execPath, ['dist/server.js'], { env: { HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: base,
      MCP_RUN_PILOT_DATA_DIR: dir,
      MCP_AUTH_TOKEN: token, OAUTH_APPROVAL_PASSWORD: password, MCP_AUDIT_STDERR: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const finishInput = listed.body.result.tools.find((v) => v.name === 'finish_run').inputSchema;
  assert.doesNotMatch(JSON.stringify(finishInput), /report_kind|summary/);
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
    input, encoding: 'utf8', env: { MCP_RUN_PILOT_DATA_DIR: dir },
  }));
  const cli = (...args) => cliWithInput(undefined, ...args);
  assert.ok(cli('clients').some((c) => c.clientId === writer.clientId));
  assert.equal(cli('active').runId, id);
  assert.equal(cli('wait', id, '2').validation, 'accepted');
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const report = cli('kpis', today, tomorrow);
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.cohort, 'utc_reservation_day_by_version_and_kind');
  assert.equal(report.daily[0].kind, 'catalog');
  assert.equal(report.byVersion[0].kind, 'catalog');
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

async function sharedFixture(t, executorBridge = false) {
  const port = await portOnLoopback();
  const base = `http://127.0.0.1:${port}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-run-shared-'));
  const normal = path.join(dir, 'normal'), pilot = path.join(dir, 'pilot');
  const auditPath = path.join(normal, 'audit.jsonl');
  const env = { MCP_DATA_DIR: normal, MCP_RUN_PILOT_DATA_DIR: pilot, MCP_RUN_PILOT_SHARED: 'true', MCP_EXECUTOR_BRIDGE: String(executorBridge) };
  let child;
  const stopServer = async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'close'); }
  };
  const startServer = async (bridge) => {
    child = spawn(process.execPath, ['dist/server.js'], { env: { ...env, MCP_EXECUTOR_BRIDGE: String(bridge),
      HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: base, MCP_AUDIT_LOG_PATH: auditPath,
      MCP_AUTH_TOKEN: token, OAUTH_APPROVAL_PASSWORD: password, MCP_AUDIT_STDERR: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.resume(); child.stderr.resume();
    let health;
    for (let i = 0; i < 80; i++) {
      try { health = await (await fetch(`${base}/health`)).json(); break; } catch { await wait(25); }
    }
    assert.equal(health?.mode, 'run-pilot-shared');
  };
  t.after(async () => {
    await stopServer();
    await rm(dir, { recursive: true, force: true });
  });
  await startServer(executorBridge);
  const context = async (value) => {
    const r = await post(base, value, 'initialize', init);
    assert.ok(r.session);
    await post(base, value, 'notifications/initialized', {}, r.session);
    return (method, params) => post(base, value, method, params, r.session);
  };
  const restart = async (bridge) => { await stopServer(); await startServer(bridge); };
  return { base, dir, auditPath, env, context, restart };
}

const names = async (rpc) => new Set((await rpc('tools/list', {})).body.result.tools.map((v) => v.name));
const tool = (rpc, name, args) => rpc('tools/call', { name, arguments: args });
const catalogTools = ['start_run', 'list_plan_modules', 'finish_run'];

test('mesmo endpoint mantém catálogo normal e isola o cliente OAuth durante uma tentativa', { timeout: 20_000 }, async (t) => {
  const { base, dir, env, context } = await sharedFixture(t);
  const writer = await oauth(base, 'writer');
  const other = await oauth(base, 'other');
  const call = await context(writer.token);
  const alt = await context(other.token);
  const staticCall = await context(token);
  const listed = await names(call);
  const staticNames = await names(staticCall);
  assert.equal(staticNames.size, 18);
  assert.equal(listed.size, 21);
  assert.deepEqual([...listed].filter((name) => !staticNames.has(name)).sort(), [...catalogTools].sort());

  // OAuth do conector não deve dar acesso ao painel; o login do operador continua.
  const monitor = await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${writer.token}` } });
  assert.equal(monitor.status, 401);
  const operator = await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(operator.status, 200);
  const id = randomUUID();
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const cli = (input, ...args) => JSON.parse(execFileSync(process.execPath, ['dist/run-pilot-cli.js', ...args], { input,
    encoding: 'utf8', env }));
  const catalog = JSON.stringify({ schema_version: 1, modules: [{ id: 'api' }], initiatives: [{ module: 'api', status: 'EXECUTING' }] });
  cli(catalog, 'reserve', id, 'listar', 'cccc-epoch-1',
    'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab', writer.clientId, deadline, '--catalog-stdin');
  assert.equal((await tool(alt, 'start_run', { run_id: id })).body.result.isError, true);
  assert.equal((await tool(call, 'start_run', { run_id: id })).body.result.isError, undefined);
  const readArgs = { path: dir };
  assert.equal((await tool(call, 'list_directory', readArgs)).body.result.isError, true);
  assert.equal((await tool(alt, 'list_directory', readArgs)).body.result.isError, undefined);
  assert.equal((await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${writer.token}` } })).status, 401);
  cli(undefined, 'release', id, 'operator_reconciled');
  assert.equal((await tool(call, 'list_directory', readArgs)).body.result.isError, undefined);
});

test('executor com OAuth PKCE grava checkpoints e relato para revisão local', { timeout: 20_000 }, async (t) => {
  const { base, dir, auditPath, env, context, restart } = await sharedFixture(t, true);
  const writer = await oauth(base, 'writer');
  const other = await oauth(base, 'writer'); // Mesmo nome exibido, outro principal.
  const call = await context(writer.token);
  const alt = await context(other.token);
  const staticNames = await names(await context(token));
  const expected = [...catalogTools, 'record_progress'];
  const visible = await names(call);
  assert.equal(staticNames.size, 18);
  assert.equal(visible.size, 22);
  assert.deepEqual([...visible].filter((name) => !staticNames.has(name)).sort(), expected.sort());
  assert.ok(expected.every((name) => !staticNames.has(name)));

  const id = randomUUID();
  const chat = 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab';
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const cli = ({ input, ...options }, ...args) => spawnSync(process.execPath, ['dist/run-pilot-cli.js', ...args], {
    input, encoding: 'utf8', env: { ...env, ...options },
  });
  const flagOff = { MCP_EXECUTOR_BRIDGE: 'false' };
  const runCli = (code, ...args) => {
    const out = cli({}, ...args);
    assert.equal(out.status, code, out.stderr);
    return out.stdout ? JSON.parse(out.stdout) : null;
  };
  const reserve = ['reserve-executor', id, 'fixture-task', 'fixture-binding', chat, writer.clientId, deadline];
  const rejected = cli({}, ...reserve.slice(0, 5), 'unknown-fixture-client', deadline);
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /PILOT_WRITER_NOT_APPROVED/);
  const disabled = cli(flagOff, ...reserve);
  assert.equal(disabled.status, 2);
  assert.match(disabled.stderr, /EXECUTOR_BRIDGE_DISABLED/);
  const reservation = runCli(0, ...reserve);
  assert.equal(reservation.kind, 'executor');
  assert.equal(reservation.chatOrigin, 'unattested');
  assert.deepEqual(runCli(0, ...reserve), reservation);

  const first = { seq: 1, stage: 'analysis', state: 'in_progress', evidenceRef: 'private-checkpoint-ref' };
  const checkpoint = async (progress, rpc = call, runId = id) => (await tool(rpc, 'record_progress', { run_id: runId, progress })).body.result;
  const denied = (result, code) => {
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, code);
  };
  const ok = (result) => {
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  denied(await checkpoint(first, alt), 'RUN_NOT_AVAILABLE');
  denied(await checkpoint(first, call, randomUUID()), 'RUN_NOT_AVAILABLE');
  denied(await checkpoint(first), 'START_REQUIRED');
  denied((await tool(call, 'list_directory', { path: dir })).body.result, 'RUN_ACTIVE_ONLY_PILOT_TOOLS_ALLOWED');
  ok((await tool(call, 'start_run', { run_id: id })).body.result);
  denied((await tool(call, 'list_plan_modules', { run_id: id })).body.result, 'RUN_KIND_MISMATCH');
  denied(await checkpoint({ ...first, seq: 2 }), 'PROGRESS_SEQUENCE');
  assert.equal((await checkpoint({ ...first, evidenceRef: '/tmp/private-fixture' })).isError, true);
  const initial = ok(await checkpoint(first));
  assert.match(initial.receipt, /^[a-f0-9-]{36}$/);
  assert.equal(initial.seq, 1);
  denied(await checkpoint({ ...first, state: 'blocked' }), 'PROGRESS_CONFLICT');
  denied(await checkpoint({ ...first, seq: 2 }), 'PROGRESS_UNCHANGED');
  const second = ok(await checkpoint({ seq: 2, stage: 'verification', state: 'done' }));
  assert.equal(second.seq, 2);
  assert.notEqual(second.receipt, initial.receipt);
  assert.deepEqual(ok(await checkpoint({ state: first.state, seq: 1, evidenceRef: first.evidenceRef, stage: first.stage })), initial);
  assert.equal(runCli(0, 'status', id).latestProgress.receipt, second.receipt);

  const report = { report_kind: 'executor', status: 'ok', summary: 'Resumo sintético privado', evidenceRefs: ['private-final-ref'] };
  const finish = async (result) => (await tool(call, 'finish_run', { run_id: id, result })).body.result;
  denied(await finish({ status: 'blocked', code: 'tool_error' }), 'RUN_KIND_MISMATCH');
  const submitted = ok(await finish(report));
  assert.match(submitted.receipt, /^[a-f0-9-]{36}$/);
  assert.deepEqual(ok(await finish(report)), submitted);
  denied(await finish({ ...report, summary: 'Outro resultado' }), 'RESULT_CONFLICT');
  assert.deepEqual(ok(await checkpoint(first)), initial);
  denied(await checkpoint({ seq: 3, stage: 'handoff', state: 'done' }), 'RUN_ALREADY_REPORTED');
  assert.equal(runCli(3, 'wait', id, '1').waiting, 'result_waiting_for_delivery');
  assert.match(cli({}, 'verify', id).stderr, /DELIVERY_NOT_CONFIRMED/);
  runCli(0, 'delivery', id, 'confirmed', 'fixture-executor-event');
  const waited = cli({}, 'wait', id, '1');
  assert.equal(waited.status, 5, waited.stderr);
  const reviewed = JSON.parse(waited.stdout);
  assert.equal(reviewed.waiting, 'result_reported');
  assert.equal(reviewed.validation, null);
  assert.deepEqual(reviewed.result.value, report);
  assert.deepEqual(JSON.parse(cli(flagOff, 'status', id).stdout), reviewed);
  const verify = cli({}, 'verify', id);
  assert.equal(verify.status, 2);
  assert.match(verify.stderr, /EXECUTOR_REVIEW_REQUIRED/);

  await restart(false);
  const reconnected = await context(writer.token);
  const afterRestart = await names(reconnected);
  assert.deepEqual([...afterRestart].filter((name) => !staticNames.has(name)).sort(), [...catalogTools].sort());
  denied((await tool(reconnected, 'list_directory', { path: dir })).body.result, 'RUN_ACTIVE_ONLY_PILOT_TOOLS_ALLOWED');
  denied((await tool(reconnected, 'start_run', { run_id: id })).body.result, 'EXECUTOR_BRIDGE_DISABLED');

  for (const args of [['active'], ['status', id]]) {
    const readback = cli(flagOff, ...args);
    assert.equal(readback.status, 0, readback.stderr);
    assert.deepEqual(JSON.parse(readback.stdout), reviewed);
  }
  const releaseArgs = ['release', id, 'operator_reconciled'];
  const refusedRelease = cli(flagOff, ...releaseArgs);
  assert.equal(refusedRelease.status, 2);
  assert.match(refusedRelease.stderr, /EXECUTOR_BRIDGE_DISABLED/);
  const catalogId = randomUUID();
  const catalogInput = { ...flagOff, input: JSON.stringify({ schema_version: 1, modules: [{ id: 'api' }],
    initiatives: [{ module: 'api', status: 'EXECUTING' }] }) };
  const catalogArgs = ['reserve', catalogId, 'fixture-catalog', 'fixture-binding', chat, writer.clientId,
    new Date(Date.now() + 60_000).toISOString(), '--catalog-stdin'];
  const refusedCatalog = cli(catalogInput, ...catalogArgs);
  assert.equal(refusedCatalog.status, 2);
  assert.match(refusedCatalog.stderr, /CHAT_RESERVED/);

  const released = runCli(0, ...releaseArgs);
  const active = cli(flagOff, 'active');
  assert.equal(active.status, 0, active.stderr);
  assert.equal(JSON.parse(active.stdout), null);
  assert.deepEqual(JSON.parse(cli(flagOff, 'status', id).stdout), released);
  assert.equal(released.releaseCode, 'operator_reconciled');
  assert.equal((await tool(reconnected, 'list_directory', { path: dir })).body.result.isError, undefined);

  const next = cli(catalogInput, ...catalogArgs);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(JSON.parse(next.stdout).kind, 'catalog');
  ok((await tool(reconnected, 'start_run', { run_id: catalogId })).body.result);
  const read = ok((await tool(reconnected, 'list_plan_modules', { run_id: catalogId })).body.result);
  assert.deepEqual(read.modules, ['api']);
  ok((await tool(reconnected, 'finish_run', { run_id: catalogId,
    result: { status: 'ok', readReceipt: read.receipt, modules: read.modules } })).body.result);
  const delivery = cli(flagOff, 'delivery', catalogId, 'confirmed', 'fixture-catalog-event');
  assert.equal(delivery.status, 0, delivery.stderr);
  const accepted = cli(flagOff, 'wait', catalogId, '1');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).validation, 'accepted');

  const audit = await readFile(auditPath, 'utf8');
  const calls = audit.trim().split('\n').map((line) => JSON.parse(line));
  for (const name of ['record_progress', 'finish_run']) {
    const logged = calls.find((event) => event.tool === name && event.result?.outcome === 'success');
    assert.deepEqual(logged?.args, { run_id: id });
  }
  for (const privateValue of [first.evidenceRef, report.summary, ...report.evidenceRefs, initial.receipt, submitted.receipt]) {
    assert.ok(!audit.includes(privateValue));
    assert.ok(!waited.stderr.includes(privateValue));
  }
});
