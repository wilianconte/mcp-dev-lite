import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { McpMonitor } from '../dist/monitor.js';
import { MCP_SERVER_VERSION } from '../dist/version.js';

const DAY = 86_400_000;
const base = Date.UTC(2026, 9, 1, 12);
const fixture = `schema_version: 1
modules:
  - id: api
  - id: crm
  - id: plan
initiatives:
  - module: api
    status: EXECUTING
  - module: api
    status: EXECUTING
  - module: crm
    status: VALIDATING
  - module: plan
    status: EXECUTING
`;

async function setup(t) {
  const { openRunStore, loadPlanSnapshot } = await import('../dist/run-pilot.js');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcp-run-pilot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const catalog = path.join(dir, 'catalog.yaml');
  writeFileSync(catalog, fixture);
  const dbPath = path.join(dir, 'runs.sqlite');
  let now = base;
  const open = () => openRunStore(dbPath, () => now);
  const db = open();
  t.after(() => db.close());
  const id = randomUUID();
  const prepare = { runId: id, taskId: 'listar-modulos', bindingId: 'cccc-actor-chat-epoch-1', chatUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab', writer: 'oauth-luisy', deadlineMs: base + 600_000 };
  const snapshot = () => loadPlanSnapshot(catalog);
  return { db, id, prepare, snapshot, open, setNow: (value) => { now = value; }, catalog, loadPlanSnapshot };
}

test('resultado do LUISY sobrevive a reinício, mas só é aceito com entrega e leitura comprovadas', async (t) => {
  const { db, id, prepare, snapshot, open } = await setup(t);
  db.reserve(prepare, snapshot);
  assert.throws(() => db.reserve({ ...prepare, runId: randomUUID() }, snapshot), /CHAT_RESERVED/);
  assert.throws(() => db.start(id, 'other-client'), /RUN_NOT_AVAILABLE/);
  assert.throws(() => db.listModules(id, 'oauth-luisy'), /START_REQUIRED/);
  const start = db.start(id, 'oauth-luisy');
  assert.deepEqual(db.start(id, 'oauth-luisy'), start);
  const read = db.listModules(id, 'oauth-luisy');
  assert.deepEqual(read.modules, ['api', 'plan']);
  assert.throws(() => db.finish(id, 'oauth-luisy', { status: 'ok', readReceipt: randomUUID(), modules: read.modules }), /READ_RECEIPT_REQUIRED/);
  const submitted = { status: 'ok', readReceipt: read.receipt, modules: ['plan', 'api'] };
  const finish = db.finish(id, 'oauth-luisy', submitted);
  assert.throws(() => db.verify(id), /DELIVERY_NOT_CONFIRMED/);
  const reopened = open();
  t.after(() => reopened.close());
  assert.equal(reopened.status(id).result.receipt, finish.receipt);
  assert.deepEqual(reopened.finish(id, 'oauth-luisy', submitted), finish);
  assert.throws(() => reopened.finish(id, 'oauth-luisy', { ...submitted, modules: ['api'] }), /RESULT_CONFLICT/);
  reopened.recordDelivery(id, 'ambiguous', null);
  assert.throws(() => reopened.verify(id), /DELIVERY_NOT_CONFIRMED/);
  reopened.recordDelivery(id, 'confirmed', 'cccc-event-1');
  assert.equal(reopened.verify(id).validation, 'accepted');
  assert.equal(reopened.status(id).chatOrigin, 'unattested');
});

test('prazo expirado mantém reserva e um resultado tardio não passa para a geração seguinte', async (t) => {
  const { db, id, prepare, snapshot, setNow } = await setup(t);
  db.reserve(prepare, snapshot);
  db.start(id, 'oauth-luisy');
  setNow(base + 600_001);
  assert.equal(db.status(id).waiting, 'deadline_exceeded');
  assert.throws(() => db.finish(id, 'oauth-luisy', { status: 'blocked', code: 'cannot_complete' }), /RUN_EXPIRED/);
  const newRun = { ...prepare, runId: randomUUID(), deadlineMs: base + 700_000 };
  assert.throws(() => db.reserve(newRun, snapshot), /CHAT_RESERVED/);
  db.release(id, 'operator_reconciled');
  db.reserve(newRun, snapshot);
  assert.throws(() => db.start(id, 'oauth-luisy'), /RUN_NOT_AVAILABLE/);
  assert.equal(db.status(newRun.runId).waiting, 'delivery');
});

test('lista incompleta é rejeitada e expurgo preserva série agregada sem recontar', async (t) => {
  const { db, id, prepare, snapshot, setNow } = await setup(t);
  db.reserve(prepare, snapshot);
  db.start(id, 'oauth-luisy');
  db.recordDelivery(id, 'confirmed', 'cccc-event-2');
  const read = db.listModules(id, 'oauth-luisy');
  db.finish(id, 'oauth-luisy', { status: 'ok', readReceipt: read.receipt, modules: ['api'] });
  assert.equal(db.verify(id).validation, 'rejected');
  db.release(id, 'operator_reconciled');
  setNow(base + 31 * DAY);
  const before = db.kpis('2026-10-01', '2026-10-02');
  assert.equal(before[0].day, '2026-10-01');
  assert.equal(before[0].version, MCP_SERVER_VERSION);
  assert.equal(before[0].runs, 1);
  assert.equal(before[0].rejected, 1);
  assert.equal(db.retention(false).rawRuns, 1);
  assert.ok(db.status(id));
  assert.equal(db.retention(true).rawRuns, 1);
  assert.throws(() => db.status(id), /RUN_NOT_FOUND/);
  assert.deepEqual(db.kpis('2026-10-01', '2026-10-02'), before);
  assert.equal(db.retention(true).rawRuns, 0);
  setNow(base + 181 * DAY);
  assert.equal(db.retention(true).aggregateDays, 1);
  assert.deepEqual(db.kpis('2026-10-01', '2026-10-02'), []);
});

test('terminar chamada expulsa do histórico não deixa contador em execução', () => {
  const monitor = new McpMonitor(1);
  monitor.registerSession({ sessionId: 'session', contextId: 'context', clientId: 'oauth', authType: 'oauth' });
  const a = monitor.startToolCall({ sessionId: 'session', contextId: 'context', tool: 'read_file', args: {} });
  const b = monitor.startToolCall({ sessionId: 'session', contextId: 'context', tool: 'list_directory', args: {} });
  const result = { content: [{ type: 'text', text: 'ok' }] };
  monitor.finishToolCall(a, { result });
  monitor.finishToolCall(b, { result });
  assert.equal(monitor.getStats().inFlightCalls, 0);
  assert.notEqual(monitor.getContextSnapshots()[0].status, 'executando');
});

test('chamada com contexto avulso segue em execução após sair do histórico e fechar a sessão', () => {
  const monitor = new McpMonitor(1);
  monitor.registerSession({ sessionId: 'session', clientId: 'oauth', authType: 'oauth' });
  const scoped = monitor.startToolCall({ sessionId: 'session', contextId: 'diagnostico', tool: 'read_file', args: {} });
  const other = monitor.startToolCall({ sessionId: 'session', tool: 'read_file', args: {} });
  const row = (id) => monitor.getContextSnapshots().find(item => item.contextId === id);
  assert.equal(row('diagnostico').inFlightCount, 1);
  assert.equal(row('sem_contexto').inFlightCount, 1);
  monitor.closeSession('session');
  assert.equal(row('sem_contexto').inFlightCount, 0);
  assert.equal(row('diagnostico').status, 'executando');
  monitor.finishToolCall(scoped, { error: 'fixture-only' });
  assert.equal(row('sem_contexto').errorCount, 0);
  assert.deepEqual([row('diagnostico').totalCalls, row('diagnostico').errorCount, row('diagnostico').inFlightCount], [1, 1, 0]);
  assert.notEqual(row('diagnostico').status, 'executando');
  monitor.finishToolCall(other, { result: { content: [{ type: 'text', text: 'ok' }] } });
  assert.equal(row('sem_contexto').inFlightCount, 0);
});

test('contexto vinculado mantém totais de chamada avulsa após expulsão do histórico', () => {
  const monitor = new McpMonitor(1);
  monitor.registerSession({ sessionId: 'bound', contextId: 'module-a', clientId: 'oauth', authType: 'oauth' });
  monitor.registerSession({ sessionId: 'direct', clientId: 'oauth', authType: 'oauth' });
  const bound = monitor.startToolCall({ sessionId: 'bound', tool: 'read_file', args: {} });
  monitor.finishToolCall(bound, {});
  const direct = monitor.startToolCall({ sessionId: 'direct', contextId: 'module-a', tool: 'read_files', args: {} });
  monitor.finishToolCall(direct, { error: 'fixture-only' });
  monitor.finishToolCall(monitor.startToolCall({ sessionId: 'direct', tool: 'read_file', args: {} }), {});
  const rows = new Map(monitor.getContextSnapshots().map(row => [row.contextId, row]));
  assert.deepEqual([rows.get('module-a').totalCalls, rows.get('module-a').errorCount], [2, 1]);
  assert.deepEqual([rows.get('sem_contexto').totalCalls, rows.get('sem_contexto').errorCount], [1, 0]);
});

test('janela protege telemetria acima do limite de diagnóstico por sessão', () => {
  const monitor = new McpMonitor(1);
  monitor.registerSession({ sessionId: 'direct', clientId: 'oauth', authType: 'oauth' });
  for (let index = 0; index < 65; index += 1) {
    monitor.finishToolCall(monitor.startToolCall({ sessionId: 'direct', contextId: `ctx-${index}`, tool: 'read_file', args: {} }), {});
  }
  const rows = () => new Map(monitor.getContextSnapshots().map(row => [row.contextId, row]));
  assert.equal(rows().get('ctx-0')?.totalCalls, 1);
  assert.equal(rows().get('ctx-64')?.totalCalls, 1);
  monitor.finishToolCall(monitor.startToolCall({ sessionId: 'direct', tool: 'read_file', args: {} }), {});
  assert.equal(rows().get('ctx-63')?.totalCalls, 1);
  assert.equal(rows().get('ctx-64')?.totalCalls, 1);
  const expired = new Map(monitor.getContextSnapshots(Date.now() + 300_000).map(row => [row.contextId, row]));
  assert.equal(expired.get('ctx-63')?.status, 'ocioso');
  // Mesmo sem vaga no diagnóstico por sessão, o histórico preserva a execução como ociosa.
  assert.equal(expired.get('ctx-64')?.status, 'ocioso');
  assert.equal(expired.get('ctx-64')?.totalCalls, 1);
  assert.equal(monitor.getContextExecutions('ctx-64').completed.length, 1);
  assert.equal(rows().get('sem_contexto')?.totalCalls, 1);
});

test('atividade do transporte não substitui a última ferramenta do contexto', () => {
  const monitor = new McpMonitor(2);
  monitor.registerSession({ sessionId: 'bound', contextId: 'module-a', clientId: 'oauth', authType: 'oauth' });
  monitor.registerSession({ sessionId: 'direct', clientId: 'oauth', authType: 'oauth' });
  const finish = (sessionId, tool, contextId, at, error) => {
    const id = monitor.startToolCall({ sessionId, tool, contextId, args: {}, startedAtMs: at });
    monitor.finishToolCall(id, { finishedAtMs: at, error });
  };
  finish('direct', 'read_file', 'module-a', 1, undefined);
  finish('bound', 'read_files', undefined, 2, 'fixture-only');
  const row = () => monitor.getContextSnapshots().find(item => item.contextId === 'module-a');
  const last = () => [row().lastTool, row().lastOutcome];
  monitor.touchSession('bound');
  assert.equal(row().lastActivityMs, 2);
  assert.deepEqual(last(), ['read_files', 'error']);
  finish('direct', 'search_code', 'other', 3, undefined);
  finish('direct', 'git_overview', 'other', 4, undefined);
  assert.deepEqual(last(), ['read_files', 'error']);
});
