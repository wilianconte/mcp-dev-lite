import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MCP_SERVER_VERSION } from '../dist/version.js';
import { McpMonitor } from '../dist/monitor.js';
import { releasePeriods } from '../dist/audit-retention.js';

const ended = { content: [{ type: 'text', text: 'status: completed\nexit_code: 0' }] };
const finished = { is_error: false, outcome: 'success', job_outcome: 'success', exit_code: 0 };

function assertWait(report) {
  const p = report.current.polling;
  assert.equal(p.pollCommandCalls, 7);
  assert.equal(p.longWaitPolls, 2);
  assert.equal(p.longWaitPollPct, 66.7);
  assert.deepEqual(p.wait, {
    defaulted: 1, explicitShort: 1, explicitLong: 1, notApplicable: 3, unknown: 1,
    responseDurationMs: { n: 3, p50: 9, p95: 12 },
  });
  assert.equal(p.expectedRefusals, 1);
  assert.equal(p.lookupFailures, 1);
}

test('poll wait counts default and explicit values independently of a quick response', () => {
  const monitor = new McpMonitor();
  const run = (args, ms, error) => {
    const start = Date.now();
    const id = monitor.startToolCall({ tool: 'poll_command', args, startedAtMs: start, admitted: error !== 'CONTEXT_REQUIRED' });
    monitor.finishToolCall(id, { finishedAtMs: start + ms, ...(error ? { error } : { result: ended }) });
  };
  run({}, 9);
  run({ wait_ms: 0 }, 4);
  run({ wait_ms: 180000 }, 12);
  run({ kill: true }, 11);
  run({}, 1, 'CONTEXT_REQUIRED');
  run({}, 1, 'Job nao encontrado ou expirado');
  run({ wait_ms: 180001 }, 3);
  assertWait(monitor.getKpiReport('all', 'none'));
});

test('poll wait replay keeps missing arguments distinct from omission and does not invent response duration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'poll-wait-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'audit.jsonl');
  const tick = Date.now() - 60_000;
  const cases = [
    { args: {}, duration_ms: 9, result: finished },
    { args: { wait_ms: 0 }, duration_ms: 4, result: finished },
    { args: { wait_ms: 180000 }, duration_ms: 12, result: finished },
    { args: { kill: true }, duration_ms: 11, result: finished },
    { args: {}, duration_ms: 1, error: 'CONTEXT_REQUIRED' },
    { args: {}, duration_ms: 1, error: 'Job nao encontrado ou expirado' },
    { duration_ms: 3, result: finished },
  ];
  const encode = (r, i) => JSON.stringify({ tool: 'poll_command', event: 'mcp.tool_call', version: MCP_SERVER_VERSION,
    timestamp: new Date(tick + i).toISOString(), ...r }) + '\n';
  const lines = cases.map(encode);
  await writeFile(file + '.1', lines.slice(0, 3).join(''));
  await writeFile(file, lines.slice(3).join(''));
  const monitor = new McpMonitor();
  await monitor.hydrateFromAuditFile(file);
  assertWait(monitor.getKpiReport('all', 'none'));
  await writeFile(file, encode({ args: {}, result: finished }, 0));
  await writeFile(file + '.1', '');
  const noDuration = new McpMonitor();
  await noDuration.hydrateFromAuditFile(file);
  const p = noDuration.getKpiReport('all', 'none').current.polling;
  assert.equal(p.longWaitPolls, 1);
  assert.deepEqual(p.wait.responseDurationMs, { n: 0, p50: null, p95: null });
});

test('unverified historical defaults and resultless audit rows do not report a measured wait', async t => {
  const root = await mkdtemp(join(tmpdir(), 'poll-wait-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'audit.jsonl');
  const entries = [
    { version: '1.4.5', args: {}, result: finished },
    { version: '1.4.6', args: {}, result: finished },
    { version: MCP_SERVER_VERSION, args: {} },
    { version: MCP_SERVER_VERSION, args: { wait_ms: null }, result: finished },
  ];
  const tick = Date.now() - 60_000;
  await writeFile(file, entries.map((row, i) => JSON.stringify({ tool: 'poll_command', event: 'mcp.tool_call',
    timestamp: new Date(tick + i).toISOString(), duration_ms: 0, ...row }) + '\n').join(''));
  const monitor = new McpMonitor();
  await monitor.hydrateFromAuditFile(file);
  const p = monitor.getKpiReport('all', 'none').current.polling;
  assert.equal(p.pollCommandCalls, 4);
  assert.deepEqual(p.wait, { defaulted: 1, explicitShort: 0, explicitLong: 0, notApplicable: 0, unknown: 3,
    responseDurationMs: { n: 1, p50: 0, p95: 0 } });
  const empty = new McpMonitor().getKpiReport('all', 'none').current.polling;
  assert.equal(empty.longWaitPollPct, 0);
  assert.deepEqual(empty.wait.responseDurationMs, { n: 0, p50: null, p95: null });
});

async function replayOne(t, row) {
  const root = await mkdtemp(join(tmpdir(), 'poll-wait-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'audit.jsonl');
  await writeFile(file, JSON.stringify({ version: MCP_SERVER_VERSION, tool: 'poll_command', event: 'mcp.tool_call',
    timestamp: new Date(Date.now() - 1000).toISOString(), args: {}, duration_ms: 9, ...row }) + '\n');
  const monitor = new McpMonitor();
  await monitor.hydrateFromAuditFile(file);
  return monitor.getKpiReport('all', 'none').current.polling.wait;
}

test('poll replay does not infer a wait default merely from a known release period', async t => {
  releasePeriods.set('9.0.0', 'fixture');
  t.after(() => releasePeriods.delete('9.0.0'));
  const wait = await replayOne(t, { version: '9.0.0', result: finished });
  assert.equal(wait.unknown, 1);
  assert.equal(wait.responseDurationMs.n, 0);
});

test('poll replay does not treat array or malformed summaries as completed responses', async t => {
  for (const result of [[], {}, { is_error: false, outcome: 'unexpected' }, { is_error: false, outcome: 'success', job_outcome: 'tool_error' }]) {
    const wait = await replayOne(t, { result });
    assert.equal(wait.unknown, 1);
    assert.equal(wait.responseDurationMs.n, 0);
  }
});

test('poll replay excludes an explicit kill even if no result was recorded', async t => {
  const wait = await replayOne(t, { args: { kill: true } });
  assert.equal(wait.notApplicable, 1);
  assert.equal(wait.unknown, 0);
  assert.equal(wait.responseDurationMs.n, 0);
});

test('poll replay rejects a non-boolean is_error rather than treating it as a known failure', async t => {
  const malformed = await replayOne(t, { result: { is_error: 'false', outcome: 'success' } });
  assert.equal(malformed.unknown, 1);
  assert.equal(malformed.notApplicable, 0);
  assert.equal(malformed.responseDurationMs.n, 0);
  for (const row of [{ error: 'Job nao encontrado ou expirado' }, { result: { is_error: true, outcome: 'success' } },
    { result: { is_error: false, outcome: 'tool_error' } }]) {
    const genuine = await replayOne(t, row);
    assert.equal(genuine.notApplicable, 1);
    assert.equal(genuine.responseDurationMs.n, 0);
  }
});
