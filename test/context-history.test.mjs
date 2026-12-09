import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditToolCall } from '../dist/audit.js';
import { McpMonitor } from '../dist/monitor.js';

const CLOCK = Date.UTC(2026, 11, 3, 18);
const result = { content: [{ type: 'text', text: 'fixture-result-body' }] };
const start = (m, contextId, tool, at, admitted = true) => m.startToolCall({ contextId, tool, startedAtMs: at, admitted, args: { content: 'fixture-private-argument' } });
const finish = (m, name, tool, at) => m.finishToolCall(start(m, name, tool, at - 1), { result, finishedAtMs: at });
const context = (m, id, at) => m.getContextSnapshots(at).find(row => row.contextId === id);

test('a stale completion does not replace a more recent retained context at capacity', () => {
  const m = new McpMonitor(2);
  for (let i = 0; i < 1024; i++) finish(m, `recent-${i}`, 'read_file', CLOCK + 400_000 + i);
  finish(m, 'stale', 'list_files', CLOCK);
  assert.deepEqual(m.getContextExecutions('stale').completed, []);
  assert.equal(m.getContextExecutions('recent-0').completed.length, 1);
  assert.equal(m.getSnapshot().contextCoverage.historyPartial, true);
});

test('a quiet context remains idle after another context fills the global execution feed', () => {
  const m = new McpMonitor(3);
  finish(m, 'quiet', 'read_file', CLOCK);
  for (let i = 0; i < 12; i++) finish(m, 'loud', 'list_files', CLOCK + 400_000 + i);
  assert.ok(m.getSnapshot().transactions.every(row => row.contextId === 'loud'));
  const row = context(m, 'quiet', CLOCK + 400_020);
  assert.equal(row?.status, 'ocioso', 'o contexto ocioso não pode sumir pelo volume de outro contexto');
  assert.equal(row.lastActivityMs, CLOCK);
  assert.equal(row.lastTool, 'read_file');
});

test('recent history is per exact context with ten completed entries plus admitted calls in flight', () => {
  const m = new McpMonitor(2);
  const target = 'fixture';
  for (let i = 0; i < 12; i++) finish(m, target, `read_${i}`, CLOCK + i);
  finish(m, 'fixture-other', 'other_tool', CLOCK + 200);
  const denied = start(m, target, 'denied_tool', CLOCK + 201, false);
  m.finishToolCall(denied, { error: 'CONTEXT_MISMATCH', finishedAtMs: CLOCK + 202 });
  const flight = start(m, target, 'in_flight', CLOCK + 203);
  for (let i = 0; i < 4; i++) finish(m, 'fixture-other', 'other_tool', CLOCK + 204 + i);
  const history = m.getContextExecutions(target);
  assert.deepEqual(history.running.map(row => row.tool), ['in_flight']);
  assert.deepEqual(history.completed.map(row => row.tool), Array.from({ length: 10 }, (_, i) => `read_${11 - i}`));
  assert.doesNotMatch(JSON.stringify(history), /fixture-private-argument|fixture-result-body|fixture-other|denied_tool/);
  m.finishToolCall(flight, { result, finishedAtMs: CLOCK + 500 });
  const finished = m.getContextExecutions(target);
  assert.deepEqual(finished.running, []);
  assert.equal(finished.completed.length, 10);
  assert.equal(finished.completed[0].tool, 'in_flight');
});

test('restart restores an idle context from audit older than the global feed', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-context-history-'));
  const prevEnv = process.env;
  t.after(async () => { process.env = prevEnv; await rm(root, { recursive: true, force: true }); });
  const audit = path.join(root, 'audit.jsonl');
  process.env = { ...process.env, MCP_AUDIT_LOG_PATH: audit, MCP_AUDIT_STDERR: 'false' };
  let now = CLOCK;
  t.mock.method(Date, 'now', () => now);
  await auditToolCall({ tool: 'read_file', args: {}, contextId: 'restart-quiet', result, startedAtMs: now - 2 });
  for (let i=0; i<8; i++) {
    now = CLOCK + 400_000 + i;
    await auditToolCall({ tool: 'list_files', args: {}, contextId: 'restart-busy', result, startedAtMs: now - 2 });
  }
  now += 10;
  const m = new McpMonitor(2);
  await m.hydrateFromAuditFile(audit);
  assert.ok(m.getSnapshot().transactions.every(row => row.contextId === 'restart-busy'));
  assert.equal(context(m, 'restart-quiet', now)?.status, 'ocioso');
  const history = m.getContextExecutions('restart-quiet');
  assert.deepEqual(history.completed.map(row => row.tool), ['read_file']);
  assert.equal(history.completed[0].durationMs, 2);
});

const audited = (context_id, tool, at, extra = {}) => ({
  event: 'mcp.tool_call', version: '1.5.12', context_id, tool,
  timestamp: new Date(at).toISOString(), duration_ms: 5, ...extra,
});
const writeAudit = (file, rows) => writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');

test('rotation recovery keeps distinct ties and actor errors while rejecting non-admitted audit events', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-context-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'audit.jsonl');
  const same = audited('quiet', 'poll_command', CLOCK, {
    args: { job_id: 'fixture-job-id' },
    result: { outcome: 'success', job_outcome: 'running', preview: 'fixture-preview' },
    remote_ip: '192.0.2.37',
  });
  await writeAudit(file + '.1', [
    same, same,
    audited('quiet', 'read_file', CLOCK, { error: 'fixture-actor-error' }),
    audited('quiet', 'start_run', CLOCK, { error: 'RUN_NOT_AVAILABLE' }),
    audited('quiet', 'malformed_outcome', CLOCK, { result: { job_outcome: 'fixture-private-outcome' } }),
    audited('epoch', 'read_file', 0),
    audited('epoch', 'mcp_ping', CLOCK, { event: 'mcp.ping' }),
    audited(' quiet', 'invalid', CLOCK),
    audited('sem_contexto', 'reserved', CLOCK),
    audited('quiet', 'bad_timestamp', CLOCK, { timestamp: 'invalid' }),
  ]);
  await writeAudit(file, [
    ...Array.from({ length: 15 }, (_, i) => audited('busy', 'list_files', CLOCK + 400_000 + i)),
    audited('quiet', 'denied', CLOCK + 500_000, { error: 'CONTEXT_MISMATCH' }),
    audited('quiet', 'transport_only', CLOCK + 500_001, { event: 'mcp.session' }),
  ]);
  const m = new McpMonitor(1);
  await m.hydrateFromAuditFile(file);
  assert.deepEqual(m.getSnapshot().transactions.map(row => row.tool), ['transport_only']);
  assert.deepEqual(m.getContextExecutions('quiet').completed.map(row => [row.tool, row.status, row.outcome]), [
    ['malformed_outcome', 'ok', 'success'], ['start_run', 'error', 'tool_error'],
    ['read_file', 'error', 'tool_error'], ['poll_command', 'ok', 'running'], ['poll_command', 'ok', 'running'],
  ]);
  assert.equal(m.getContextExecutions('busy').completed.length, 10);
  assert.equal(m.getContextExecutions('epoch').completed[0].finishedAtMs, 0);
  assert.deepEqual(m.getContextExecutions(' quiet').completed, []);
  assert.deepEqual(m.getContextExecutions('sem_contexto').completed, []);
  assert.doesNotMatch(JSON.stringify(m.getContextExecutions('quiet')), /fixture-|192\.0\.2/);
  const row = context(m, 'quiet', CLOCK + 500_002);
  assert.deepEqual([row.status, row.lastActivityMs, row.totalCalls, row.errorCount], ['ocioso', CLOCK, 5, 2]);
});

test('a new history ID evicts the least recent completion without evicting protected activity or in-flight calls', () => {
  const m = new McpMonitor(1);
  for (let i = 0; i < 1024; i++) finish(m, 'ctx-' + i, 'list_files', CLOCK);
  finish(m, 'ctx-0', 'read_file', CLOCK);
  const flight = start(m, 'ctx-1', 'read_file', CLOCK + 1);
  assert.equal(m.getSnapshot().contextCoverage.historyPartial, false);
  finish(m, 'new-context', 'list_files', CLOCK + 2);
  m.recordEvent({ category: 'mcp', event: 'mcp.ping' });
  assert.deepEqual(m.getSnapshot().contextCoverage, { unprotectedCompletions: 1, historyPartial: true });
  assert.equal(m.getContextExecutions('ctx-0').completed.length, 2);
  assert.equal(m.getContextExecutions('ctx-1').completed.length, 0);
  assert.equal(m.getContextExecutions('ctx-1').running.length, 1);
  assert.equal(context(m, 'ctx-1', CLOCK + 2).status, 'executando');
  assert.equal(context(m, 'new-context', CLOCK + 2).status, 'ativo');
  assert.equal(m.getContextSnapshots(CLOCK + 300_002).filter(row => row.contextId !== 'sem_contexto').length, 1025);
  m.finishToolCall(flight, { result, finishedAtMs: CLOCK + 300_003 });
  assert.deepEqual(m.getContextExecutions('ctx-1').running, []);
  assert.equal(m.getContextExecutions('ctx-1').completed.length, 1);
  assert.equal(m.getContextExecutions('ctx-2').completed.length, 0);
});

test('context history HTTP route uses real monitor auth and returns exact, compact results', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-context-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'audit.jsonl');
  await writeAudit(file, [
    audited('Fixture._~-1', 'poll_command', CLOCK, {
      args: { job_id: 'fixture-job-id', command: 'fixture-argument' },
      result: { job_outcome: 'timeout', preview: 'fixture-preview' }, remote_ip: '192.0.2.10',
    }),
    audited('Fixture._~-12', 'other_tool', CLOCK),
  ]);
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const token = 'fixture-static-token';
  const child = spawn(process.execPath, ['dist/server.js'], {
    env: {
      HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: base, MCP_AUTH_TOKEN: token,
      MCP_DATA_DIR: root, MCP_AUDIT_LOG_PATH: file, MCP_AUDIT_STDERR: 'false',
    },
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  try {
    let ready = false;
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      if (await fetch(base + '/health').then(res => res.ok, () => false)) {
        ready = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(ready, 'synthetic server must be listening');
    const endpoint = base + '/logs/context-executions';
    const url = id => endpoint + '?context_id=' + encodeURIComponent(id);
    const headers = { authorization: 'Bearer ' + token, accept: 'application/json' };
    const unauthorized = await fetch(url('Fixture._~-1'));
    assert.equal(unauthorized.status, 401);
    assert.doesNotMatch(await unauthorized.text(), /poll_command|fixture-job-id|fixture-argument/);
    const login = await fetch(base + '/logs/login', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ token }),
    });
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie').split(';', 1)[0];
    const response = await fetch(url('Fixture._~-1'), { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-robots-tag'), 'noindex');
    const body = await response.text();
    assert.deepEqual(JSON.parse(body), {
      completed: [{
        tool: 'poll_command', status: 'ok', outcome: 'timeout',
        startedAtMs: CLOCK - 5, finishedAtMs: CLOCK, durationMs: 5,
      }],
      running: [],
    });
    assert.doesNotMatch(body, /fixture-|192\.0\.2|other_tool/);
    for (const query of ['', '?context_id[]=fixture', '?context_id=a&context_id=b',
      ...['', 'sem_contexto', 'a'.repeat(129), ' fixture', 'fixture\n', 'fíxture', 'a/b', '.fixture']
        .map(id => '?context_id=' + encodeURIComponent(id))]) {
      const invalid = await fetch(endpoint + query, { headers });
      assert.equal(invalid.status, 400, query);
      assert.equal(invalid.headers.get('cache-control'), 'no-store');
    }
    for (const id of ['Fixture', 'fixture._~-1', 'a'.repeat(128)]) {
      const missing = await fetch(url(id), { headers });
      assert.equal(missing.status, 200);
      assert.deepEqual(await missing.json(), { completed: [], running: [] });
    }
  } finally {
    child.kill();
    await exited;
  }
});
