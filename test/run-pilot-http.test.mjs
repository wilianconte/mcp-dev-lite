import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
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
  assert.match(initA.body.result.instructions, /start_run não cria reserva nem inicia consulta direta.*run_id fornecido pelo Xico/);
  assert.doesNotMatch(initA.body.result.instructions, /git_overview|search_code|read_files?/);
  assert.ok(initA.session && initB.session);
  await post(base, writer.token, 'notifications/initialized', {}, initA.session);
  await post(base, other.token, 'notifications/initialized', {}, initB.session);
  const listed = await post(base, writer.token, 'tools/list', {}, initA.session);
  assert.deepEqual(listed.body.result.tools.map((v) => v.name).sort(), ['finish_run', 'list_plan_modules', 'start_run']);
  assert.match(listed.body.result.tools.find((v) => v.name === 'start_run').description, /Não cria reserva nem inicia consulta direta.*run_id fornecido pelo Xico/);
  const finishInput = listed.body.result.tools.find((v) => v.name === 'finish_run').inputSchema;
  assert.doesNotMatch(JSON.stringify(finishInput), /report_kind|summary/);
  const store = openRunStore(path.join(dir, 'runs.sqlite'));
  t.after(() => store.close());
  const id = randomUUID();
  const logicalTask = `task:${randomUUID()}`;
  store.reserve({ runId: id, taskId: logicalTask, bindingId: 'cccc-epoch-1', chatUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab', writer: writer.clientId,
    deadlineMs: Date.now() + 60_000 }, () => ({ sha256: 'a'.repeat(64), modules: ['catalog-private-synthetic-name'] }));
  const call = (name, args, identity = writer, session = initA.session) => post(base, identity.token, 'tools/call', { name, arguments: { context_id: 'fixture-pilot', ...args } }, session);
  for (const name of ['write_file', 'run_command', 'verify_run', 'get_run']) {
    const denied = await call(name, {}); assert.ok(denied.body?.error || denied.body?.result?.isError, name);
  }
  assert.equal((await call('start_run', { run_id: id }, other, initA.session)).status, 403);
  for (const method of ['GET', 'DELETE']) {
    const crossSession = await fetch(`${base}/mcp`, { method, headers: { authorization: `Bearer ${other.token}`, 'mcp-session-id': initA.session } });
    assert.equal(crossSession.status, 403);
  }
  assert.equal((await call('start_run', { run_id: id }, other, initB.session)).body.result.isError, true);
  const unavailable = (await call('start_run', { run_id: randomUUID() })).body.result;
  assert.equal(unavailable.isError, true);
  assert.equal(unavailable.content[0].text, 'RUN_NOT_AVAILABLE');
  assert.match(unavailable.content[1].text, /Xico.*reserva válida/);
  assert.doesNotMatch(unavailable.content[1].text, /git_overview|search_code|read_files?|context_id/);
  const missingContext = await post(base, writer.token, 'tools/call', { name: 'start_run', arguments: { run_id: id } }, initA.session);
  assert.deepEqual(missingContext.body.result.structuredContent, { code: 'CONTEXT_REQUIRED', action: 'ASK_USER_FOR_CONTEXT' });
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
  const measured = cli('task-kpis', today, tomorrow);
  const [cohort] = measured.byVersion;
  assert.equal(measured.auditStatus, 'available');
  assert.deepEqual(cohort.acceptanceCoverage, { n: 1, N: 1 });
  assert.equal(cohort.effort.observedCallsPerAcceptedTask, 5, 'inclui retry real, exclui outra identidade e run desconhecido');
  assert.equal(cohort.provisional, true, 'o aceite final não fecha a janela de esforço de uma reserva ainda aberta');
  assert.ok(!JSON.stringify(measured).includes(logicalTask));
  cli('release', id, 'operator_reconciled');
  assert.equal(cli('task-kpis', today, tomorrow).byVersion[0].provisional, false);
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

async function sharedFixture(t, executorBridge = false, shared = true) {
  const port = await portOnLoopback();
  const base = `http://127.0.0.1:${port}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-run-shared-'));
  const normal = path.join(dir, 'normal'), pilot = path.join(dir, 'pilot');
  const auditPath = path.join(shared ? normal : pilot, 'audit.jsonl');
  const env = { MCP_DATA_DIR: normal, MCP_RUN_PILOT_DATA_DIR: pilot, MCP_RUN_PILOT_SHARED: String(shared), MCP_EXECUTOR_BRIDGE: String(executorBridge) };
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
    assert.equal(health?.mode, shared ? 'run-pilot-shared' : 'run-pilot');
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

test('o catálogo compartilhado OAuth não anuncia nem executa o fluxo legado de runs', { timeout: 20_000 }, async t => {
  const { base, dir, env, context, auditPath } = await sharedFixture(t, true);
  const identity = await oauth(base, 'fixture-shared-deprecation');
  const hello = await post(base, identity.token, 'initialize', init);
  assert.ok(hello.session);
  assert.doesNotMatch(hello.body.result.instructions, /\b(?:start_run|end_run|finish_run|list_plan_modules|record_progress|run_id)\b/);
  const rpc = await context(identity.token);
  const staticNames = await names(await context(token));
  const exposed = await names(rpc);
  assert.equal(staticNames.size, 18);
  assert.deepEqual(exposed, staticNames);
  const run_id = randomUUID();
  const context_id = 'fixture-deprecation';
  const store = openRunStore(path.join(env.MCP_RUN_PILOT_DATA_DIR, 'runs.sqlite'));
  t.after(() => store.close());
  store.reserve({ runId: run_id, taskId: 'deprecation', bindingId: 'fixture', writer: identity.clientId,
    deadlineMs: Date.now() + 60_000,
    chatUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab',
  }, () => ({ sha256: 'a'.repeat(64), modules: ['fixture'] }));
  const before = store.status(run_id);
  for (const name of [...catalogTools, 'end_run', 'record_progress']) {
    const { body } = await tool(rpc, name, { run_id, context_id });
    assert.match(body.error?.message ?? body.result?.content?.[0]?.text ?? '', /not found|not registered|unknown tool/i, name);
  }
  assert.deepEqual(store.status(run_id), before);
  store.release(run_id, 'operator_reconciled');
  const listed = (await tool(rpc, 'list_directory', { path: dir, context_id })).body.result;
  assert.equal(listed.isError, undefined);
  const rows = (await readFile(auditPath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.filter(row => row.event === 'mcp.tool_call').map(row => [row.tool, row.context_id]), [['list_directory', context_id]]);
});

test('a CLI não cria novas reservas no modo compartilhado legado', { timeout: 20_000 }, async t => {
  const { base, env } = await sharedFixture(t, true);
  const writer = await oauth(base, 'fixture-no-new-runs');
  const chat = 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab';
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const input = JSON.stringify({ schema_version: 1, modules: [{ id: 'api' }], initiatives: [{ module: 'api', status: 'EXECUTING' }] });
  for (const [command, flags] of [['reserve', ['--catalog-stdin']], ['reserve-executor', []]]) {
    const result = spawnSync(process.execPath, ['dist/run-pilot-cli.js', command, randomUUID(), 'fixture', 'fixture', chat, writer.clientId, deadline, ...flags],
      { env, input, encoding: 'utf8' });
    assert.match(result.stderr, /^SHARED_RUN_RESERVATIONS_RETIRED$/m, command);
    assert.equal(result.status, 2, command);
  }
  assert.equal(JSON.parse(execFileSync(process.execPath, ['dist/run-pilot-cli.js', 'active'], { env, encoding: 'utf8' })), null);
});

test('contexto explícito é obrigatório para todas as ferramentas gerais, inclusive em sessão vinculada', { timeout: 20_000 }, async (t) => {
  const { base, dir, context, auditPath } = await sharedFixture(t, true);
  const writer = await oauth(base, 'context-required-coverage');
  const rpc = await context(token);
  const oauthRpc = await context(writer.token);
  const contextId = 'fixture-context-required';
  const bound = await post(base, token, 'initialize', { ...init, _meta: { 'com.criaelo/mcp-context-id': contextId } });
  assert.ok(bound.session);
  await post(base, token, 'notifications/initialized', {}, bound.session);
  const boundRpc = (method, params) => post(base, token, method, params, bound.session);
  const file = path.join(dir, 'never-log-refused-fixture');
  const args = { path: file, content: 'synthetic context fixture' };
  const assertRequired = async (client, name, input) => {
    const result = (await tool(client, name, input)).body.result;
    assert.deepEqual(result.structuredContent, { code: 'CONTEXT_REQUIRED', action: 'ASK_USER_FOR_CONTEXT' }, name);
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /CONTEXT_REQUIRED:.*Qual é o context_id desta tarefa\?/);
  };
  await assertRequired(rpc, 'write_file', args);
  await assertRequired(boundRpc, 'write_file', args);
  await assert.rejects(access(file), { code: 'ENOENT' });
  assert.equal((await tool(boundRpc, 'write_file', { ...args, context_id: 'fixture-other' })).body.result.structuredContent.code, 'CONTEXT_MISMATCH');
  assert.equal((await tool(rpc, 'write_file', { ...args, context_id: 'sem_contexto' })).body.result.structuredContent.code, 'CONTEXT_INVALID');
  const invalidType = (await tool(rpc, 'write_file', { ...args, context_id: 123 })).body;
  assert.ok(invalidType.error || invalidType.result?.isError);
  await assert.rejects(access(file), { code: 'ENOENT' });
  assert.equal((await tool(boundRpc, 'write_file', { ...args, context_id: contextId })).body.result.isError, undefined);
  assert.equal(await readFile(file, 'utf8'), args.content);
  const absent = path.join(dir, 'fixture-should-not-exist');
  const calls = {
    git_overview: { path: '.' }, search_code: { pattern: 'fixture', path: dir }, read_file: { path: file },
    read_files: { files: [{ path: file }] }, find_files: { path: dir }, list_directory: { path: dir },
    read_image: { path: file }, stat_path: { path: file }, edit_file: { path: file, old_string: args.content, new_string: 'new' },
    multi_edit_file: { path: file, edits: [{ old_string: args.content, new_string: 'new' }] },
    write_file: { path: absent, content: 'refused' }, move_file: { source: file, destination: absent },
    make_directory: { path: absent }, delete_path: { path: file },
    run_command: { command: 'touch fixture-should-not-exist', cwd: dir },
    start_command: { command: 'touch fixture-should-not-exist', cwd: dir },
    poll_command: { job_id: 'fixture-unstarted', kill: true }, read_command_output: { artifact_id: randomUUID() },
  };
  for (const client of [rpc, oauthRpc]) {
    for (const [name, input] of Object.entries(calls)) await assertRequired(client, name, input);
  }
  await assert.rejects(access(absent), { code: 'ENOENT' });
  assert.equal(await readFile(file, 'utf8'), args.content);

  for (const client of [rpc, oauthRpc]) {
    const entries = (await client('tools/list', {})).body.result.tools;
    assert.deepEqual(entries.map(x => x.name).sort(), Object.keys(calls).sort());
    for (const entry of entries) {
      assert.ok(Object.hasOwn(entry.inputSchema.properties, 'context_id'), entry.name);
      assert.match(entry.description, /context_id.*obrigatório/i, entry.name);
    }
  }
  const rows = (await readFile(auditPath, 'utf8')).trim().split('\n').map(JSON.parse);
  const refused = rows.filter(r => r.error === 'CONTEXT_REQUIRED');
  assert.equal(refused.length, 2 + 2 * Object.keys(calls).length);
  assert.ok(refused.every(r => r.context_id === null && Object.keys(r.args).length === 0 && !r.result));
  assert.ok(rows.filter(r => r.result).every(r => r.context_id === contextId));
});

test('leituras pedem contexto e mantêm auditoria e métricas de lotes', { timeout: 20_000 }, async (t) => {
  const { base, dir, env, context, auditPath } = await sharedFixture(t, true);
  const tracked = await oauth(base, 'tracked');
  const legacy = await oauth(base, 'legacy');
  const rpc = await context(tracked.token); // No context required at initialize.
  const catalog = (await rpc('tools/list', {})).body.result.tools;
  const absent = `${dir}/missing-target-not-to-log`;
  const file = 'package.json';
  for (const [name, args] of [
    ['git_overview', { path: absent }],
    ['search_code', { path: absent, pattern: 'fixture' }],
    ['read_file', { path: absent, allow_missing: true }],
    ['read_files', { files: [{ path: absent }] }],
  ]) {
    const entry = catalog.find(x => x.name === name);
    const result = (await tool(rpc, name, args)).body.result;
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { code: 'CONTEXT_REQUIRED', action: 'ASK_USER_FOR_CONTEXT' });
    assert.match(result.content[0].text, /CONTEXT_REQUIRED:.*usuário.*context_id/i);
    assert.doesNotMatch(JSON.stringify(result), /missing-target-not-to-log/);
    assert.match(entry.description, /CONTEXT_REQUIRED/);
    assert.ok(!entry.inputSchema.required?.includes('context_id'), 'schema deve permitir a recusa com orientação');
  }
  const contextId = 'diagnostico-fixture';
  const readKpis = async () => (await (await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${token}` } })).json()).kpis.current;
  const deniedKpis = await readKpis();
  assert.equal(deniedKpis.reliability.totalCalls, 4);
  assert.equal(deniedKpis.batching.readFilesCalls, 1);
  assert.equal(deniedKpis.batching.avgFilesPerReadBatch, 0);
  const batch = { files: [{ path: file, limit: 1 }, { path: 'package-lock.json', limit: 1 }], context_id: contextId };
  assert.equal((await tool(rpc, 'read_files', batch)).body.result.isError, undefined);
  const mixedKpis = await readKpis();
  assert.equal(mixedKpis.reliability.totalCalls, 5);
  assert.equal(mixedKpis.batching.readFilesCalls, 2);
  assert.equal(mixedKpis.batching.avgFilesPerReadBatch, 2);
  assert.equal((await tool(rpc, 'read_file', { path: file, limit: 1, context_id: contextId })).body.result.isError, undefined);
  assert.equal((await tool(rpc, 'search_code', { path: file, pattern: 'mcp-dev-agent', context_id: contextId })).body.result.isError, undefined);
  assert.equal((await tool(rpc, 'read_file', { path: file, context_id: 'sem_contexto' })).body.result.structuredContent?.code, 'CONTEXT_INVALID');

  const loop = await post(base, tracked.token, 'initialize', { ...init, _meta: { 'com.criaelo/mcp-context-id': contextId } });
  assert.ok(loop.session);
  await post(base, tracked.token, 'notifications/initialized', {}, loop.session);
  const bound = (method, params) => post(base, tracked.token, method, params, loop.session);
  assert.equal((await tool(bound, 'read_file', { path: file, limit: 1, context_id: contextId })).body.result.isError, undefined);
  assert.equal((await tool(bound, 'read_file', { path: file, context_id: 'another' })).body.result.structuredContent?.code, 'CONTEXT_MISMATCH');
  for (const identity of [legacy.token, token]) {
    assert.equal((await tool(await context(identity), 'read_file', { path: file, limit: 1, context_id: 'fixture-other-client' })).body.result.isError, undefined);
  }

  const runId = randomUUID();
  const store = openRunStore(path.join(env.MCP_RUN_PILOT_DATA_DIR, 'runs.sqlite'), Date.now, { executorBridge: true });
  t.after(() => store.close());
  store.reserve({ runId, taskId: 'listar', bindingId: 'cccc-epoch-1', writer: tracked.clientId, deadlineMs: Date.now() + 60_000,
    chatUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab',
  }, () => ({ sha256: 'a'.repeat(64), modules: ['fixture-only'] }));
  assert.equal((await tool(rpc, 'read_file', { path: file, context_id: 'fixture-reserved' })).body.result.content[0].text, 'RUN_ACTIVE_ONLY_PILOT_TOOLS_ALLOWED');
  const audit = await readFile(auditPath, 'utf8');
  const rows = audit.trim().split('\n').map(line => JSON.parse(line));
  assert.doesNotMatch(audit, /missing-target-not-to-log/);
  assert.deepEqual(rows.filter(x => x.error === 'CONTEXT_REQUIRED').map(x => [x.context_id, x.args]), Array.from({ length: 4 }, () => [null, {}]));
  assert.deepEqual(rows.filter(x => x.context_id === contextId && !x.error).map(x => x.tool), ['read_files', 'read_file', 'search_code', 'read_file']);
  const snapshot = await (await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(snapshot.contexts.find(x => x.contextId === contextId).totalCalls, 5); // Live monitor includes the rejected request on the bound session, without counting it as admitted.
});

test('consulta direta com OAuth orienta e correlaciona leituras sem sugerir um piloto', { timeout: 20_000 }, async (t) => {
  const { base, dir, auditPath, context, env } = await sharedFixture(t, true);
  const writer = await oauth(base, 'direct');
  const rpc = await context(writer.token);
  const listed = (await rpc('tools/list', {})).body.result.tools;
  assert.ok(listed.every(entry => !Object.hasOwn(entry.inputSchema.properties ?? {}, 'run_id')));
  const scoped = listed.filter((entry) => Object.hasOwn(entry.inputSchema.properties ?? {}, 'context_id'));
  const diagnosticNames = ['git_overview', 'read_file', 'read_files', 'search_code'];
  assert.equal(scoped.length, listed.length);
  assert.equal(listed.length, 18);
  const choice = { git_overview: /branch e commit/, read_file: /um arquivo/, read_files: /vários arquivos/, search_code: /localizar evidências/ };
  for (const { name, description } of scoped) {
    if (choice[name]) assert.match(description, choice[name]);
    assert.match(description, /context_id.*obrigatório.*usuário/i);
  }
  for (const { inputSchema } of scoped) {
    assert.equal(inputSchema.properties.context_id.type, 'string');
    assert.match(inputSchema.properties.context_id.description, /fornecido ou confirmado pelo usuário/);
    assert.ok(!inputSchema.required?.includes('context_id'));
  }
  const staticCall = await context(token);
  const staticList = (await staticCall('tools/list', {})).body.result.tools;
  assert.equal(staticList.length, 18);
  assert.ok(staticList.every((entry) => Object.hasOwn(entry.inputSchema.properties ?? {}, 'context_id')));

  const contextId = 'diagnostico-modulo-api';
  const file = 'package.json';
  const direct = (await tool(rpc, 'read_file', { path: file, limit: 1, context_id: contextId })).body.result;
  assert.equal(direct.isError, undefined, direct.content[0].text);
  for (const [name, args] of [
    ['git_overview', { path: '.', limit: 1 }],
    ['search_code', { path: file, pattern: 'mcp-dev-agent', fixed_strings: true }],
    ['read_files', { files: [{ path: file, limit: 1 }] }],
  ]) {
    const result = (await tool(rpc, name, { ...args, context_id: ` ${contextId} ` })).body.result;
    assert.equal(result.isError, undefined, result.content[0].text);
  }
  const unscoped = (await tool(rpc, 'list_directory', { path: dir, context_id: contextId })).body.result;
  assert.equal(unscoped.isError, undefined, unscoped.content[0].text);
  const legacy = (await tool(rpc, 'read_file', { path: file, limit: 1 })).body.result;
  assert.equal(legacy.structuredContent.code, 'CONTEXT_REQUIRED');
  const invalid = (await tool(rpc, 'read_file', { path: file, context_id: 'sem_contexto' })).body.result;
  assert.equal(invalid.isError, true);
  assert.deepEqual(invalid.structuredContent, { code: 'CONTEXT_INVALID', action: 'CORRECT_TOOL_CONTEXT' });
  assert.equal(invalid.content[0].text, 'CONTEXT_INVALID');
  assert.match(invalid.content[1].text, /confirme com o usuário.*context_id.*1 a 128/i);

  const boundId = 'contexto-fixado';
  const bound = await post(base, writer.token, 'initialize', { ...init, _meta: { 'com.criaelo/mcp-context-id': boundId } });
  assert.ok(bound.session);
  const instructions = bound.body.result.instructions;
  assert.doesNotMatch(instructions, /\b(?:start_run|finish_run|end_run|run_id)\b/);
  for (const name of diagnosticNames) assert.ok(instructions.includes(name));
  assert.match(instructions, /context_id fornecido ou confirmado pelo usuário/);
  assert.match(instructions, /passe o mesmo context_id em cada chamada/);
  await post(base, writer.token, 'notifications/initialized', {}, bound.session);
  const boundCall = (method, params) => post(base, writer.token, method, params, bound.session);
  const conflict = (await tool(boundCall, 'read_file', { path: file, context_id: contextId })).body.result;
  assert.equal(conflict.isError, true);
  assert.deepEqual(conflict.structuredContent, { code: 'CONTEXT_MISMATCH', action: 'MATCH_OR_REOPEN_CONTEXT' });
  assert.equal(conflict.content[0].text, 'CONTEXT_MISMATCH');
  assert.match(conflict.content[1].text, /explicitamente.*context_id.*nova sessão/i);
  assert.doesNotMatch(JSON.stringify(conflict), /contexto-fixado|diagnostico-modulo-api/);
  assert.equal((await tool(boundCall, 'read_file', { path: file, limit: 1 })).body.result.structuredContent.code, 'CONTEXT_REQUIRED');
  assert.equal((await tool(boundCall, 'read_file', { path: file, limit: 1, context_id: boundId })).body.result.isError, undefined);

  const other = await oauth(base, 'reserved');
  const reservedCall = await context(other.token);
  const runId = randomUUID();
  const store = openRunStore(path.join(dir, 'pilot', 'runs.sqlite'), Date.now, { executorBridge: true });
  t.after(() => store.close());
  store.reserve({
    runId, taskId: 'listar', bindingId: 'cccc-epoch-1', writer: other.clientId, deadlineMs: Date.now() + 60_000,
    chatUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab',
  }, () => ({ sha256: 'a'.repeat(64), modules: ['fixture-only'] }));
  const blocked = (await tool(reservedCall, 'search_code', { path: file, pattern: 'mcp-dev-agent', context_id: 'fixture-reserved-diagnostic' })).body.result;
  assert.equal(blocked.isError, true);
  assert.equal(blocked.content[0].text, 'RUN_ACTIVE_ONLY_PILOT_TOOLS_ALLOWED');
  assert.match(blocked.content[1].text, /operador.*reconciliar a reserva/);
  assert.doesNotMatch(blocked.content[1].text, /run_id/);
  assert.equal((await tool(reservedCall, 'search_code', { path: file, pattern: 'mcp-dev-agent', context_id: 'sem_contexto' })).body.result.structuredContent.code, 'CONTEXT_INVALID');
  store.release(runId, 'operator_reconciled');

  const audit = await readFile(auditPath, 'utf8');
  const lines = audit.trim().split('\n').map(line => JSON.parse(line));
  const reads = lines.filter(row => row.tool === 'read_file');
  assert.deepEqual(reads.filter(row => !row.error).map(row => row.context_id ?? null), [contextId, boundId]);
  assert.deepEqual(reads.filter(row => row.error).map(row => [row.error, row.args]), [['CONTEXT_REQUIRED', {}], ['CONTEXT_INVALID', {}], ['CONTEXT_MISMATCH', {}], ['CONTEXT_REQUIRED', {}]]);
  assert.deepEqual(lines.filter(row => row.context_id === contextId).map(row => row.tool).sort(), [...diagnosticNames, 'list_directory'].sort());
  assert.deepEqual(lines.filter(row => row.error === 'RUN_ACTIVE_ONLY_PILOT_TOOLS_ALLOWED').map(row => [row.context_id, row.args]), [['fixture-reserved-diagnostic', {}]]);
  assert.equal(lines.find(row => row.tool === 'list_directory')?.context_id, contextId);
  assert.ok(lines.every(row => !Object.hasOwn(row.args, 'context_id')));
  assert.doesNotMatch(audit, /reconciliar a reserva|fixture-reserved-diagnostic.*list_plan_modules/);
  const snapshot = await (await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${token}` } })).json();
  const transactions = snapshot.transactions.filter(row => row.contextId === contextId);
  assert.deepEqual(transactions.map(row => row.tool).sort(), [...diagnosticNames, 'list_directory'].sort());
  assert.ok(transactions.every(row => !Object.hasOwn(row.args, 'context_id')));
  const expectedUnscoped = snapshot.transactions.filter(row => row.category === 'tool_call' && row.contextId === null).length;
  assert.equal(snapshot.contexts.find(row => row.contextId === 'sem_contexto').totalCalls, expectedUnscoped);
  assert.equal(snapshot.contexts.find(row => row.contextId === contextId).totalCalls, diagnosticNames.length + 1);
  const sameContext = await post(base, writer.token, 'initialize', { ...init, _meta: { 'com.criaelo/mcp-context-id': contextId } });
  assert.ok(sameContext.session);
  await post(base, writer.token, 'notifications/initialized', {}, sameContext.session);
  assert.equal((await tool((method, params) => post(base, writer.token, method, params, sameContext.session), 'read_file', { path: file, limit: 1, context_id: contextId })).body.result.isError, undefined);
  const mixed = await (await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(mixed.contexts.find(row => row.contextId === contextId).totalCalls, diagnosticNames.length + 2);
  assert.equal(mixed.contexts.find(row => row.contextId === 'sem_contexto').totalCalls, expectedUnscoped);
  assert.equal(JSON.parse(execFileSync(process.execPath, ['dist/run-pilot-cli.js', 'active'], { env, encoding: 'utf8' })), null);
  assert.ok(dir);
  assert.equal((await tool(reservedCall, 'read_file', { path: file, limit: 1, context_id: 'fixture-after-release' })).body.result.isError, undefined);
});

const contextualTool = (rpc, name, args) => tool(rpc, name, { context_id: 'fixture-pilot', ...args });

test('modo compartilhado preserva a guarda de reservas legadas e a reconciliação local', { timeout: 20_000 }, async (t) => {
  const { base, dir, env, context } = await sharedFixture(t);
  const writer = await oauth(base, 'writer');
  const other = await oauth(base, 'other');
  const call = await context(writer.token);
  const alt = await context(other.token);
  const staticCall = await context(token);
  const listed = await names(call);
  const staticNames = await names(staticCall);
  assert.equal(staticNames.size, 18);
  assert.deepEqual(listed, staticNames);

  // OAuth do conector não deve dar acesso ao painel; o login do operador continua.
  const monitor = await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${writer.token}` } });
  assert.equal(monitor.status, 401);
  const operator = await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(operator.status, 200);
  const id = randomUUID();
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['dist/run-pilot-cli.js', ...args], { encoding: 'utf8', env }));
  const store = openRunStore(path.join(env.MCP_RUN_PILOT_DATA_DIR, 'runs.sqlite'));
  t.after(() => store.close());
  store.reserve({ runId: id, taskId: 'listar', bindingId: 'fixture', writer: writer.clientId, deadlineMs: Date.now() + 60_000,
    chatUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab',
  }, () => ({ sha256: 'a'.repeat(64), modules: ['api'] }));
  assert.equal(cli('active').runId, id);
  const readArgs = { path: dir };
  assert.equal((await contextualTool(call, 'list_directory', readArgs)).body.result.isError, true);
  assert.equal((await contextualTool(alt, 'list_directory', readArgs)).body.result.isError, undefined);
  assert.equal((await fetch(`${base}/logs/api`, { headers: { authorization: `Bearer ${writer.token}` } })).status, 401);
  cli('release', id, 'operator_reconciled');
  assert.equal(cli('active'), null);
  assert.equal((await contextualTool(call, 'list_directory', readArgs)).body.result.isError, undefined);
});

test('executor isolado com OAuth PKCE grava checkpoints e relato para revisão local', { timeout: 20_000 }, async (t) => {
  const { base, dir, auditPath, env, context, restart } = await sharedFixture(t, true, false);
  const writer = await oauth(base, 'writer');
  const other = await oauth(base, 'writer'); // Mesmo nome exibido, outro principal.
  const call = await context(writer.token);
  const alt = await context(other.token);
  const expected = [...catalogTools, 'record_progress'];
  const visible = await names(call);
  assert.deepEqual(visible, new Set(expected));
  assert.equal((await post(base, token, 'initialize', init)).status, 401);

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
  const checkpoint = async (progress, rpc = call, runId = id) => (await contextualTool(rpc, 'record_progress', { run_id: runId, progress })).body.result;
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
  const absentContext = {
    start_run: { run_id: id }, list_plan_modules: { run_id: id }, record_progress: { run_id: id, progress: first },
    finish_run: { run_id: id, result: { report_kind: 'executor', status: 'blocked', code: 'tool_error', summary: 'fixture' } },
  };
  const before = runCli(0, 'status', id);
  for (const [name, args] of Object.entries(absentContext)) {
    const refusal = (await tool(call, name, args)).body.result;
    assert.deepEqual(refusal.structuredContent, { code: 'CONTEXT_REQUIRED', action: 'ASK_USER_FOR_CONTEXT' }, name);
  }
  assert.deepEqual(runCli(0, 'status', id), before);
  const generic = (await contextualTool(call, 'list_directory', { path: dir })).body;
  assert.match(generic.error?.message ?? generic.result?.content?.[0]?.text ?? '', /not found|not registered|unknown tool/i);
  ok((await contextualTool(call, 'start_run', { run_id: id })).body.result);
  denied((await contextualTool(call, 'list_plan_modules', { run_id: id })).body.result, 'RUN_KIND_MISMATCH');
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
  const finish = async (result) => (await contextualTool(call, 'finish_run', { run_id: id, result })).body.result;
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
  assert.deepEqual(afterRestart, new Set(catalogTools));
  denied((await contextualTool(reconnected, 'start_run', { run_id: id })).body.result, 'EXECUTOR_BRIDGE_DISABLED');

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
  assert.deepEqual(await names(reconnected), new Set(catalogTools));

  const next = cli(catalogInput, ...catalogArgs);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(JSON.parse(next.stdout).kind, 'catalog');
  ok((await contextualTool(reconnected, 'start_run', { run_id: catalogId })).body.result);
  const read = ok((await contextualTool(reconnected, 'list_plan_modules', { run_id: catalogId })).body.result);
  assert.deepEqual(read.modules, ['api']);
  ok((await contextualTool(reconnected, 'finish_run', { run_id: catalogId,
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
