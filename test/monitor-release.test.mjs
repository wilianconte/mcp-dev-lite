import assert from 'node:assert/strict';
import test from 'node:test';
import { Script, runInNewContext } from 'node:vm';
import { McpMonitor } from '../dist/monitor.js';

const at = 10_000;
const result = (text) => ({ content: [{ type: 'text', text }] });
const start = (monitor, params = {}) =>
  monitor.startToolCall({ tool: 'read_file', args: {}, startedAtMs: at, ...params });
const context = (monitor, id, now) => monitor.getContextSnapshots(now).find(row => row.contextId === id);
const open = (monitor, sessionId, contextId) => monitor.registerSession({
  sessionId, contextId, clientId: 'fixture', authType: 'static',
});

test('estado nomeado segue chamadas admitidas apesar de protocolo, reconexão e expulsão do ring', () => {
  const monitor = new McpMonitor(1);
  const row = (now) => context(monitor, 'bound', now);
  open(monitor, 'original', 'bound');
  monitor.touchSession('original', { sseConnected: true });
  monitor.recordEvent({ category: 'mcp', event: 'mcp.tools_list', contextId: 'bound' });
  assert.equal(row(at).status, 'sem_atividade');
  const denied = start(monitor, { sessionId: 'original', admitted: false });
  assert.equal(row(at).status, 'sem_atividade');
  monitor.finishToolCall(denied, { error: 'CONTEXT_MISMATCH', finishedAtMs: at });
  assert.equal(row(at).lastActivityAt, null);

  const pending = start(monitor, { sessionId: 'original' });
  monitor.closeSession('original');
  monitor.recordEvent({ category: 'auth', event: 'fixture' });
  assert.equal(row(at + 400_000).status, 'executando');
  assert.equal(row(at + 400_000).inFlightCount, 1);
  const finished = at + 400_001;
  monitor.finishToolCall(pending, { error: 'fixture-only', finishedAtMs: finished });
  assert.equal(row(finished).status, 'ativo');
  assert.deepEqual([row(finished).totalCalls, row(finished).errorCount], [2, 2]);
  assert.equal(row(finished + 299_999).status, 'ativo');
  assert.equal(row(finished + 300_000).status, 'ocioso');
  open(monitor, 'replacement', 'bound');
  monitor.touchSession('replacement');
  assert.equal(row(finished + 300_001).status, 'ocioso');
  assert.equal(row(finished + 300_001).lastActivityMs, finished);
  start(monitor, { sessionId: 'replacement', startedAtMs: finished + 300_002 });
  assert.equal(row(finished + 300_002).status, 'executando');
});

test('1024 conclusões protegidas, chamadas em voo e recuperação após overflow', () => {
  const monitor = new McpMonitor(1);
  const ids = Array.from({ length: 1025 }, (_, i) => start(monitor, { contextId: 'ctx-' + i }));
  const flight = monitor.getContextSnapshots(at + 299_999);
  assert.equal(flight.length, 1025);
  assert.ok(flight.every(row => row.status === 'executando' && row.inFlightCount === 1));
  for (const id of ids.slice(0, 1024)) monitor.finishToolCall(id, { finishedAtMs: at });
  const full = monitor.getContextSnapshots(at + 299_999);
  assert.equal(full.filter(row => row.status === 'ativo').length, 1024);
  assert.equal(full.find(row => row.contextId === 'ctx-1024').status, 'executando');

  monitor.finishToolCall(ids[1024], { finishedAtMs: at + 299_999 });
  monitor.recordEvent({ category: 'mcp', event: 'fixture' });
  assert.deepEqual(monitor.getSnapshot().contextCoverage, { unprotectedCompletions: 1, historyPartial: true });
  // A conclusão fora da proteção de cinco minutos agora pode ter linha própria pelo histórico.
  assert.equal(monitor.getContextSnapshots(at + 299_999).length, 1026); // 1024 protegidos + histórico do excedente + sem_contexto
  assert.equal(context(monitor, 'ctx-1024', at + 299_999).status, 'ativo');
  assert.deepEqual(monitor.getContextExecutions('ctx-0').completed, [], 'a capacidade do histórico não elimina a janela ativa');
  assert.equal(context(monitor, 'ctx-0', at + 299_999).status, 'ativo');
  assert.equal(context(monitor, 'ctx-0', at + 300_000), undefined);

  const next = start(monitor, { contextId: 'ctx-1024', startedAtMs: at + 300_000 });
  monitor.finishToolCall(next, { finishedAtMs: at + 300_000 });
  monitor.recordEvent({ category: 'mcp', event: 'fixture' });
  assert.equal(context(monitor, 'ctx-1024', at + 300_000).status, 'ativo');
  assert.equal(monitor.getSnapshot().contextCoverage.unprotectedCompletions, 1);
});

test('totais protegidos reconciliam sessões, overrides e ring mesmo após expulsão da sessão', () => {
  const monitor = new McpMonitor(2);
  open(monitor, 'bound', 'work');
  open(monitor, 'direct');
  const finish = (sessionId, contextId, error) =>
    monitor.finishToolCall(start(monitor, { sessionId, contextId }), { finishedAtMs: at, error });
  finish('bound', undefined);
  finish('direct', 'work', 'fixture-only');
  finish(undefined, 'work');
  const totals = () => {
    const row = context(monitor, 'work', at);
    return [row.totalCalls, row.errorCount, row.inFlightCount];
  };
  assert.deepEqual(totals(), [3, 1, 0]);
  monitor.closeSession('bound');
  monitor.closeSession('direct');
  for (let i = 0; i < 50; i++) {
    open(monitor, 'filler-' + i);
    monitor.closeSession('filler-' + i);
  }
  assert.deepEqual(totals(), [3, 1, 0]);
  monitor.recordEvent({ category: 'mcp', event: 'fixture' });
  monitor.recordEvent({ category: 'mcp', event: 'fixture' });
  assert.deepEqual(totals(), [3, 1, 0]);
});

test('fixture de KPIs reconcilia chamadas, recusas, processos e observações repetidas', () => {
  const monitor = new McpMonitor(2);
  const finish = (tool, outcome, args) =>
    monitor.finishToolCall(start(monitor, { tool, args }), { finishedAtMs: at, ...outcome });
  finish('read_file', { error: 'fixture exception' });
  finish('read_file', { error: 'CONTEXT_REQUIRED' });
  finish('start_run', { error: 'RUN_NOT_AVAILABLE' });
  finish('run_command', { result: result('exit_code: 0') });
  finish('run_command', { result: result('exit_code: 3') });
  finish('run_command', { result: result('exit_code: timeout') });
  finish('start_command', { result: result('status: running') });
  finish('start_command', { error: 'fixture spawn error' });
  finish('poll_command', { error: 'Job nao encontrado ou expirado.' });
  finish('poll_command', { error: 'RUN_ACTIVE_ONLY_PILOT_TOOLS_ALLOWED' });
  for (let i = 0; i < 2; i++) {
    finish('poll_command', { result: result('status: completed\nexit_code: 3') }, { job_id: 'same-fixture' });
  }
  finish('poll_command', { result: result('status: running') });
  finish('poll_command', { result: result('status: killed') });
  finish('poll_command', { result: result('status: output_limit') });
  finish('poll_command', { result: result('status: timed_out') });
  finish('poll_command', { result: result('status: completed\nexit_code: 0') });
  finish('poll_command', { result: result('fixture sem resultado de processo') });
  finish('read_command_output', { result: result('exit_code: 3') });

  const kpi = monitor.getKpiReport().current;
  assert.equal(kpi.reliability.totalCalls, 19);
  assert.equal(kpi.reliability.totalErrors, 8);
  assert.deepEqual(kpi.callOutcomes, { calls: 19, toolFailures: 3, expectedRefusals: 3, handled: 13 });
  assert.deepEqual(kpi.commandResults, { calls: 5, success: 1, nonzero: 1, timeout: 1, running: 1, killed: 0, outputLimit: 0, unobserved: 1 });
  assert.equal(kpi.polling.pollCommandCalls, 10);
  assert.equal(kpi.polling.pollErrors, 2);
  assert.equal(kpi.polling.lookupFailures, 1);
  assert.equal(kpi.polling.expectedRefusals, 1);
  assert.deepEqual(kpi.polling.jobResults, { calls: 8, success: 1, nonzero: 2, timeout: 1, running: 1, killed: 1, outputLimit: 1, unobserved: 1 });
});

test('relógio da aba mantém ociosidade com SSE atrasado e reconexão', () => {
  const monitor = new McpMonitor();
  const route = monitor.router().stack.find(layer => layer.route?.path === '/logs');
  let html;
  const response = {
    setHeader() {}, status() { return this; }, type() { return this; }, send(body) { html = body; },
  };
  route.route.stack[0].handle({ query: {}, headers: {} }, response);
  assert.doesNotThrow(() => new Script(html.match(/<script>([\s\S]+?)<\/script>/)[1]));
  const script = html.match(/  function contextStatusClass\(status\) \{[\s\S]+?\n  (?=el\('contexts-tbody'\)\.addEventListener)/)?.[0];
  assert.ok(script);

  const state = { contexts: new Map() };
  let tick = 0;
  const nodes = Object.fromEntries(['filter-context-status', 'filter-context-search', 'context-count-badge',
    'context-coverage', 'contexts-tbody'].map(id => [id, { value: '' }]));
  const ui = runInNewContext(script + '\n({ applyContextFrame, renderContexts });', {
    state, el: id => nodes[id], esc: String, fmtTime: () => '-', fmtMmSs: n => n + 's',
    performance: { now: () => tick }, Date: { now: () => 9_000_000_000 },
  }, { timeout: 500 });
  const frame = (seq, nowMs, lastActivityMs = at, inFlightCount = 0, unprotectedCompletions = 0) => ({
    contextClock: { seq, nowMs, startedAtMs: 1 }, contextCoverage: { unprotectedCompletions },
    contexts: [{ contextId: 'fixture', lastActivityMs, lastActivityAt: new Date(lastActivityMs).toISOString(), inFlightCount }],
  });
  ui.applyContextFrame(frame(2, at));
  ui.renderContexts();
  assert.match(nodes['contexts-tbody'].innerHTML, /context-active.*Restam 300s/);
  tick = 299_999;
  ui.renderContexts();
  assert.match(nodes['contexts-tbody'].innerHTML, /context-active.*Restam 1s/);
  tick = 300_000;
  ui.renderContexts();
  assert.match(nodes['contexts-tbody'].innerHTML, /context-idle/);
  ui.applyContextFrame(frame(1, at - 1, at - 1, 1)); // Snapshot anterior ainda em voo.
  ui.renderContexts();
  assert.match(nodes['contexts-tbody'].innerHTML, /context-idle/);
  ui.applyContextFrame(frame(3, at + 299_999, at, 0, 1)); // Reconexão com a mesma conclusão.
  tick += 2_000;
  ui.renderContexts();
  assert.match(nodes['contexts-tbody'].innerHTML, /context-idle.*Ocioso há 2s/);
  assert.match(nodes['context-coverage'].textContent, /1.*sem proteção/);
  ui.applyContextFrame(frame(4, at + 302_000, at + 301_999));
  ui.renderContexts();
  assert.match(nodes['contexts-tbody'].innerHTML, /context-active/);
});
