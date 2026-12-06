import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { auditToolCall } from '../dist/audit.js';
import { openRunStore } from '../dist/run-pilot.js';
import { MCP_SERVER_VERSION } from '../dist/version.js';

const day = 86_400_000;
const midnight = Date.parse('2025-04-03T00:00:00.000Z');
const window = ['2025-04-03', '2025-04-04'];
const writer = 'fixture-private-writer';
const chatUrl = 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab';
const taskId = () => `task:${randomUUID()}`;

function privateDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcp-task-kpis-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(dir, command = 'task-kpis', dates = window, env = {}) {
  const capture = mkdtempSync(path.join(os.tmpdir(), 'mcp-task-kpis-output-'));
  const stdout = openSync(path.join(capture, 'stdout'), 'w+', 0o600);
  const stderr = openSync(path.join(capture, 'stderr'), 'w+', 0o600);
  try {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/run-pilot-cli.js', command, ...dates], {
      stdio: ['ignore', stdout, stderr], env: { ...process.env, MCP_RUN_PILOT_DATA_DIR: dir, MCP_RUN_PILOT_SHARED: 'false',
        MCP_DATA_DIR: dir, MCP_AUDIT_LOG_PATH: 'false', MCP_EXECUTOR_BRIDGE: 'false', ...env },
    });
    assert.ifError(result.error);
    return { status: result.status, stdout: readFileSync(path.join(capture, 'stdout'), 'utf8'),
      stderr: readFileSync(path.join(capture, 'stderr'), 'utf8') };
  } finally {
    closeSync(stdout); closeSync(stderr);
    rmSync(capture, { recursive: true, force: true });
  }
}

function json(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function auditEnv(t, env) {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  process.env = { ...previous, MCP_AUDIT_STDERR: 'false', ...env };
}

function fixture(t, executorBridge = false, dir = privateDir(t)) {
  const filename = path.join(dir, 'runs.sqlite');
  let now = midnight;
  const store = openRunStore(filename, () => now, { executorBridge });
  t.after(() => store.close());
  const reserve = (task = taskId(), { bindingId = 'fixture-private-binding', kind = 'catalog', deadlineMs = now + 60_000 } = {}) => {
    const runId = randomUUID();
    const input = { runId, taskId: task, bindingId, chatUrl, writer, deadlineMs };
    if (kind === 'catalog') store.reserve(input, () => ({ sha256: 'a'.repeat(64), modules: ['api'] }));
    else store.reserveExecutor(input);
    return runId;
  };
  const submit = (id, modules = ['api']) => {
    store.recordDelivery(id, 'confirmed', `event-${id}`);
    const read = store.listModules(id, writer);
    store.finish(id, writer, { status: 'ok', readReceipt: read.receipt, modules });
  };
  const accept = (id) => assert.equal(store.verify(id).validation, 'accepted');
  return { dir, filename, store, at: (offset) => { now = midnight + offset; }, reserve, submit, accept,
    release: (id) => store.release(id, 'operator_reconciled'), start: (id) => store.start(id, writer) };
}

test('uses verified logical tasks and reconciles retained invocations from the native audit writer', async (t) => {
  const { dir, filename, store, at, reserve, submit, accept, release, start } = fixture(t);
  const audit = path.join(dir, 'audit.jsonl');
  auditEnv(t, { MCP_AUDIT_LOG_PATH: audit });
  let auditAt = midnight;
  t.mock.method(Date, 'now', () => auditAt);
  const log = (tool, id, offset, fields = {}) => {
    auditAt = midnight + offset;
    return auditToolCall({ tool, clientId: writer, args: { run_id: id }, requestId: 1,
      startedAtMs: auditAt, result: { content: [] }, ...fields });
  };

  const acceptedTask = taskId();
  const accepted = reserve(acceptedTask);
  at(1_000); start(accepted);
  await log('start_run', accepted, 1_000);
  assert.deepEqual(start(accepted), start(accepted));
  await log('list_plan_modules', accepted, 2_000, { result: undefined, error: 'fixture-private-error' });
  at(3_000); submit(accepted);
  await log('finish_run', accepted, 3_000);
  renameSync(audit, `${audit}.1`);
  at(13_000); accept(accepted); accept(accepted);
  release(accepted);

  at(14_000);
  const failedTask = taskId();
  const failed = reserve(failedTask);
  start(failed);
  await log('start_run', failed, 14_000);
  at(15_000); store.finish(failed, writer, { status: 'failed', code: 'tool_error' });
  await log('finish_run', failed, 15_000);
  release(failed);
  const unstarted = reserve();
  release(unstarted);
  await log('finish_run', failed, 15_001);
  await log('start_run', failed, 14_000, { clientId: 'other-writer' });
  await log('start_run', failed, 14_000, { version: '9.9.9' });
  await log('start_run', failed, 13_999);
  await log('start_run', failed, 14_000, { clientId: undefined });
  await log('read_file', failed, 14_000);
  await log('start_run', unstarted, 15_000);
  for (const error of ['CONTEXT_REQUIRED', 'CONTEXT_INVALID', 'CONTEXT_MISMATCH', 'RUN_WAITING_FOR_GENERAL_CALLS']) {
    await log('start_run', failed, 15_001, { args: {}, result: undefined, error });
  }

  const legacy = cli(dir, 'kpis');
  assert.equal(json(legacy).byVersion[0].rates.acceptedPerRun, 1 / 3);
  const before = readFileSync(filename);
  const files = readdirSync(dir);
  const result = cli(dir);
  const report = json(result);
  assert.equal(report.scope, 'catalog');
  const [releaseReport] = report.byVersion;
  assert.equal(releaseReport.version, MCP_SERVER_VERSION);
  assert.deepEqual(releaseReport.startCoverage, { n: 2, N: 2 });
  assert.deepEqual(releaseReport.acceptanceCoverage, { n: 1, N: 2 });
  assert.equal(releaseReport.acceptedPerStartedTask, 1 / 2);
  assert.equal(releaseReport.outcomes.failed, 1);
  assert.deepEqual(releaseReport.timeToAcceptMs, { n: 1, p50: 12_000, p95: 12_000 });
  assert.equal(report.auditStatus, 'available');
  assert.deepEqual(releaseReport.effort, { retainedOnly: true, observedCalls: 5,
    startCoverage: { n: 2, N: 2 }, finishCoverage: { n: 2, N: 2 }, observedCallsPerAcceptedTask: 5 });
  for (const secret of [accepted, acceptedTask, failed, failedTask, unstarted, writer, chatUrl, dir, 'fixture-private-binding', 'fixture-private-error']) {
    assert.ok(!result.stdout.includes(secret));
  }
  assert.deepEqual(readdirSync(dir), files);
  assert.deepEqual(readFileSync(filename), before);
  assert.equal(cli(dir, 'kpis').stdout, legacy.stdout);

  await log('start_run', failed, 14_000); // A valid additional invocation counts even if its request ID repeats.
  assert.equal(json(cli(dir)).byVersion[0].effort.observedCallsPerAcceptedTask, 6);
  appendFileSync(audit, '{"partial":');
  const degraded = json(cli(dir));
  assert.equal(degraded.auditStatus, 'degraded');
  assert.equal(degraded.byVersion[0].effort.observedCalls, null);
  assert.equal(degraded.byVersion[0].effort.observedCallsPerAcceptedTask, null);
  assert.equal(degraded.byVersion[0].acceptedPerStartedTask, 1 / 2);
});

test('selects first retained start by release, including retries and decisions after the window', (t) => {
  const { dir, filename, store, at, reserve, start, submit, accept, release } = fixture(t, true);
  const earlier = taskId();
  at(-10); const prior = reserve(earlier); start(prior); release(prior);
  at(0); const retryOfPrior = reserve(earlier); start(retryOfPrior); release(retryOfPrior);
  const task = taskId();
  const first = reserve(task); start(first); release(first);
  at(100); const legacy = reserve('task:NOT-OPAQUE'); start(legacy); release(legacy);
  const executor = reserve(taskId(), { kind: 'executor' }); start(executor); release(executor);
  const otherRelease = reserve(task); start(otherRelease); release(otherRelease);
  at(day - 1_000); const retry = reserve(task, { bindingId: 'fixture-retry-binding' }); start(retry); submit(retry);
  at(day); accept(retry); release(retry);
  const atEnd = reserve(); start(atEnd); release(atEnd);
  const futureRetry = reserve(task); start(futureRetry); release(futureRetry);
  const db = new DatabaseSync(filename);
  db.prepare('UPDATE runs SET version=? WHERE id=?').run('1.0.0', otherRelease);
  db.prepare("INSERT INTO daily_rollup (day, version, kind, counters) VALUES (?, ?, 'catalog', '{}')").run('2025-04-01', '1.0.0');
  db.close();
  assert.equal(store.status(retry).validation, 'accepted');

  const report = json(cli(dir));
  assert.equal(report.dailyRollupPresent, true);
  const [oldVersion, current] = report.byVersion;
  assert.equal(oldVersion.version, '1.0.0');
  assert.deepEqual(oldVersion.acceptanceCoverage, { n: 0, N: 1 });
  assert.deepEqual(current.startCoverage, { n: 3, N: 4 });
  assert.equal(current.legacyStartsExcluded, 1);
  assert.deepEqual(current.acceptanceCoverage, { n: 1, N: 1 });
  assert.deepEqual(current.timeToAcceptMs, { n: 1, p50: day, p95: day });
  assert.equal(current.effort.startCoverage.N, 2);
});

test('counts released outcomes separately and keeps overdue open tasks provisional', (t) => {
  const { dir, store, at, reserve, start, submit, release } = fixture(t);
  const task = taskId();
  const failed = reserve(task); start(failed); store.finish(failed, writer, { status: 'failed', code: 'tool_error' }); release(failed);
  const blocked = reserve(); start(blocked); store.finish(blocked, writer, { status: 'blocked', code: 'cannot_complete' }); release(blocked);
  const rejected = reserve(); start(rejected); submit(rejected, []); assert.equal(store.verify(rejected).validation, 'rejected'); release(rejected);
  const unresolved = reserve(); start(unresolved); submit(unresolved); release(unresolved);
  const released = reserve(); start(released); release(released);
  at(100); const open = reserve(task, { deadlineMs: midnight + 1_000 }); start(open);
  const report = json(cli(dir, 'task-kpis', window, { MCP_RUN_PILOT_SHARED: 'true' }));
  assert.equal(report.auditStatus, 'disabled');
  const [version] = report.byVersion;
  assert.deepEqual(version.outcomes, { accepted: 0, open: 1, failed: 0, blocked: 1, rejected: 1, unresolved: 1, releaseOnly: 1, deadlineExceeded: 1 });
  assert.equal(version.provisional, true);
  assert.deepEqual(version.acceptanceCoverage, { n: 0, N: 5 });
  assert.deepEqual(version.timeToAcceptMs, { n: 0, p50: null, p95: null });
  assert.equal(version.effort.observedCallsPerAcceptedTask, null);
});

test('requires observed start and finish markers and honors shared audit settings', async (t) => {
  const { dir, at, reserve, start, submit, accept, release } = fixture(t);
  const id = reserve(); start(id); submit(id); accept(id);
  const sharedDir = path.join(dir, 'shared');
  const env = { MCP_RUN_PILOT_SHARED: 'true', MCP_DATA_DIR: sharedDir, MCP_AUDIT_LOG_PATH: '' };
  auditEnv(t, { MCP_DATA_DIR: sharedDir, MCP_AUDIT_LOG_PATH: '' });
  t.mock.method(Date, 'now', () => midnight + 1);
  const log = (tool) => auditToolCall({ tool, args: { run_id: id }, clientId: writer, startedAtMs: midnight, result: { content: [] } });
  const read = () => json(cli(dir, 'task-kpis', window, env));
  assert.equal(read().auditStatus, 'unavailable');
  assert.equal(existsSync(sharedDir), false);
  await log('finish_run');
  assert.deepEqual(read().byVersion[0].effort.startCoverage, { n: 0, N: 1 });
  assert.equal(read().byVersion[0].effort.observedCallsPerAcceptedTask, null);
  renameSync(path.join(sharedDir, 'audit.jsonl'), path.join(sharedDir, 'audit.jsonl.1'));
  await log('start_run');
  rmSync(path.join(sharedDir, 'audit.jsonl.1'));
  assert.deepEqual(read().byVersion[0].effort.finishCoverage, { n: 0, N: 1 });
  assert.equal(read().byVersion[0].effort.observedCallsPerAcceptedTask, null);
  await log('finish_run');
  at(2); release(id);
  assert.equal(read().byVersion[0].effort.observedCallsPerAcceptedTask, 2);
  const disabled = json(cli(dir, 'task-kpis', window, { ...env, MCP_AUDIT_LOG_PATH: 'false' }));
  assert.equal(disabled.auditStatus, 'disabled');
  assert.equal(disabled.byVersion[0].effort.observedCallsPerAcceptedTask, null);
});

test('rejects invalid UTC windows and unsafe or absent ledgers without initializing storage', (t) => {
  const dir = privateDir(t);
  const missing = path.join(dir, 'missing');
  const invalidWindows = [['2025-02-29', '2025-03-01'], ['2025-4-03', window[1]], [window[0], window[0]], [window[0], '2025-05-04']];
  for (const dates of invalidWindows) {
    const result = cli(missing, 'task-kpis', dates);
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', 'INVALID_TASK_KPI_WINDOW\n']);
  }
  const assertUnavailable = (result) => assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', 'TASK_KPI_LEDGER_UNAVAILABLE\n']);
  assertUnavailable(cli(missing));
  assertUnavailable(cli(dir));
  assert.deepEqual(readdirSync(dir), []);
  const actual = fixture(t);
  symlinkSync(actual.filename, path.join(dir, 'runs.sqlite'));
  assertUnavailable(cli(dir));
  const alias = path.join(dir, 'alias');
  symlinkSync(actual.dir, alias);
  assertUnavailable(cli(alias));
  assertUnavailable(cli(actual.dir + '/.'));
  chmodSync(actual.filename, 0o644);
  assertUnavailable(cli(actual.dir));
  chmodSync(actual.filename, 0o600);
  const db = new DatabaseSync(actual.filename);
  db.exec('PRAGMA user_version=3');
  db.close();
  const before = readFileSync(actual.filename);
  assertUnavailable(cli(actual.dir));
  assert.deepEqual(readFileSync(actual.filename), before);
  const publicDir = path.join(dir, 'public');
  mkdirSync(publicDir, { mode: 0o755 });
  assertUnavailable(cli(publicDir));
  assert.deepEqual(readdirSync(publicDir), []);
});

async function reportInProcess(t, dir) {
  auditEnv(t, { MCP_RUN_PILOT_DATA_DIR: dir, MCP_RUN_PILOT_SHARED: 'false' });
  const { taskEfficiency } = await import('../dist/task-efficiency.js');
  return () => taskEfficiency(...window);
}

test('snapshot excludes future submission and release facts', async (t) => {
  const { dir, at, reserve, start, store, release } = fixture(t);
  const id = reserve(); start(id);
  at(1_200); store.finish(id, writer, { status: 'failed', code: 'tool_error' }); release(id);
  const report = await reportInProcess(t, dir);
  t.mock.method(Date, 'now', () => midnight + 1_000);
  const [cohort] = report().byVersion;
  assert.equal(cohort.provisional, true, 'future release cannot close the cohort');
  assert.equal(cohort.outcomes.open, 1);
  assert.equal(cohort.outcomes.failed, 0);
  assert.equal(cohort.effort.finishCoverage.N, 0);
});

test('audit rollover during the SQLite snapshot suppresses effort even if both markers survive', async (t) => {
  const { dir, at, reserve, start, submit, accept, release } = fixture(t);
  const id = reserve(); start(id);
  at(1); submit(id); accept(id); release(id);
  const report = await reportInProcess(t, dir);
  const file = path.join(dir, 'audit.jsonl');
  process.env.MCP_AUDIT_LOG_PATH = file;
  const markers = t.mock.method(Date, 'now', () => midnight + 1);
  for (const tool of ['start_run', 'finish_run']) {
    await auditToolCall({ tool, args: { run_id: id }, clientId: writer, startedAtMs: midnight, result: { content: [] } });
  }
  markers.mock.restore();
  fs.writeFileSync(`${file}.1`, '', { mode: 0o600 });
  t.mock.method(Date, 'now', () => {
    renameSync(file, `${file}.1`);
    fs.writeFileSync(file, '', { mode: 0o600 });
    return midnight + 2;
  });
  const result = report();
  assert.equal(result.auditStatus, 'degraded', 'rotation spanned the evidence snapshot');
  assert.equal(result.byVersion[0].acceptedPerStartedTask, 1);
  assert.equal(result.byVersion[0].effort.observedCallsPerAcceptedTask, null);
});

test('does not read a ledger substituted after validating the original descriptor', async (t) => {
  const original = fixture(t);
  const alternate = fixture(t);
  const decoy = alternate.reserve(); alternate.start(decoy);
  const report = await reportInProcess(t, original.dir);
  const oldRead = fs.readSync;
  const inode = fs.statSync(original.filename).ino;
  let replaced = false;
  const mock = t.mock.method(fs, 'readSync', (fd, ...args) => {
    const count = oldRead(fd, ...args);
    if (!replaced && fs.fstatSync(fd).ino === inode) {
      replaced = true;
      renameSync(original.filename, `${original.filename}.original`);
      renameSync(alternate.filename, original.filename);
    }
    return count;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(report, /TASK_KPI_LEDGER_UNAVAILABLE/, 'must not query the substituted ledger');
    assert.equal(replaced, true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(original.dir).sort(), ['runs.sqlite', 'runs.sqlite.original']);
});

test('does not publish arbitrary strings from the version field', (t) => {
  const { dir, filename, reserve, start, release } = fixture(t);
  const wrong = reserve(); start(wrong); release(wrong);
  const good = reserve(); start(good); release(good);
  const unexpected = '/fixture/private/non-version';
  const db = new DatabaseSync(filename);
  db.prepare('UPDATE runs SET version=? WHERE id=?').run(unexpected, wrong);
  db.close();
  const result = cli(dir);
  assert.ok(!result.stdout.includes(unexpected) && !result.stderr.includes(unexpected));
  const report = json(result);
  assert.deepEqual(report.byVersion.map(({ version }) => version), [MCP_SERVER_VERSION]);
  assert.equal(report.invalidVersionStartsExcluded, 1);
});

test('uses the earliest valid acceptance and rejects an audit start marker before the recorded start', async (t) => {
  const { dir, at, reserve, start, submit, accept, release } = fixture(t);
  const task = taskId();
  const first = reserve(task);
  at(20); start(first); submit(first);
  at(120); accept(first); release(first);
  const retry = reserve(task);
  at(150); start(retry); submit(retry);
  at(500); accept(retry); release(retry);
  const invalid = reserve();
  at(600); start(invalid); submit(invalid);
  at(501); accept(invalid); // A clock reversal must not create an accepted latency sample.
  at(700); release(invalid);
  auditEnv(t, { MCP_AUDIT_LOG_PATH: path.join(dir, 'audit.jsonl') });
  let stamp = 0;
  t.mock.method(Date, 'now', () => midnight + stamp);
  for (const [run, tool, offset] of [
    [first, 'start_run', 19], [first, 'finish_run', 20],
    [retry, 'start_run', 150], [retry, 'finish_run', 150],
    [invalid, 'start_run', 600], [invalid, 'finish_run', 600],
  ]) {
    stamp = offset;
    await auditToolCall({ tool, args: { run_id: run }, clientId: writer, startedAtMs: midnight, result: { content: [] } });
  }
  const [cohort] = json(cli(dir)).byVersion;
  assert.deepEqual(cohort.acceptanceCoverage, { n: 1, N: 2 });
  assert.deepEqual(cohort.timeToAcceptMs, { n: 1, p50: 100, p95: 100 });
  assert.deepEqual(cohort.effort.startCoverage, { n: 2, N: 3 });
  assert.equal(cohort.effort.observedCallsPerAcceptedTask, null);
});

test('cannot timestamp a stale ledger copy after a concurrent verification and release', async (t) => {
  const { dir, at, reserve, start, submit, accept, release } = fixture(t);
  const id = reserve(); start(id); submit(id);
  const report = await reportInProcess(t, dir);
  let verified = false;
  t.mock.method(Date, 'now', () => {
    if (!verified) {
      verified = true;
      at(10); accept(id); release(id);
    }
    return midnight + 11;
  });
  let result;
  try { result = report(); }
  catch (error) { assert.match(error.message, /^TASK_KPI_LEDGER_UNAVAILABLE$/); }
  assert.equal(verified, true, 'test moved the ledger during capture');
  if (result) {
    assert.equal(result.byVersion[0].acceptedPerStartedTask, 1, 'a newer cutoff cannot describe an older ledger');
    assert.equal(result.byVersion[0].provisional, false);
  }
});

test('does not open another ledger via a substituted validated directory', async (t) => {
  const original = fixture(t);
  const alternate = fixture(t);
  const decoy = alternate.reserve(); alternate.start(decoy);
  const report = await reportInProcess(t, original.dir);
  const oldLstat = fs.lstatSync;
  const displaced = `${original.dir}.displaced`;
  const firstBytes = readFileSync(original.filename);
  const otherBytes = readFileSync(alternate.filename);
  let replaced = false;
  const mock = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const st = oldLstat(file, ...args);
    if (!replaced && file === original.dir) {
      replaced = true;
      renameSync(original.dir, displaced);
      symlinkSync(alternate.dir, original.dir);
    }
    return st;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(report, /TASK_KPI_LEDGER_UNAVAILABLE/, 'directory replacement must not disclose the other cohort');
    assert.equal(replaced, true);
    assert.deepEqual(readFileSync(path.join(displaced, 'runs.sqlite')), firstBytes);
    assert.deepEqual(readFileSync(alternate.filename), otherBytes);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (replaced) { fs.unlinkSync(original.dir); renameSync(displaced, original.dir); }
  }
});

test('aliased audit segments cannot double the observed effort', async (t) => {
  const { dir, at, reserve, start, submit, accept, release } = fixture(t);
  const id = reserve(); start(id);
  at(2); submit(id); accept(id); release(id);
  const file = path.join(dir, 'audit.jsonl');
  auditEnv(t, { MCP_AUDIT_LOG_PATH: file });
  t.mock.method(Date, 'now', () => midnight + 2);
  for (const tool of ['start_run', 'finish_run']) {
    await auditToolCall({ tool, args: { run_id: id }, clientId: writer, startedAtMs: midnight, result: { content: [] } });
  }
  fs.linkSync(file, `${file}.1`);
  const result = json(cli(dir));
  const [cohort] = result.byVersion;
  assert.equal(cohort.acceptedPerStartedTask, 1);
  assert.equal(result.auditStatus, 'degraded');
  assert.equal(cohort.effort.observedCallsPerAcceptedTask, null);
});

test('rejects an ancestor replaced by a symlink after checking the configured path', async (t) => {
  const root = privateDir(t);
  const ancestor = path.join(root, 'original');
  const alternateAncestor = path.join(root, 'alternate');
  const original = fixture(t, false, path.join(ancestor, 'pilot'));
  const alternate = fixture(t, false, path.join(alternateAncestor, 'pilot'));
  alternate.start(alternate.reserve());
  const report = await reportInProcess(t, original.dir);
  const originalBytes = readFileSync(original.filename);
  const alternateBytes = readFileSync(alternate.filename);
  assert.deepEqual(report().byVersion, [], 'the selected pilot has no started task');

  const oldRealpath = fs.realpathSync;
  const displaced = `${ancestor}.displaced`;
  let replaced = false;
  const mock = t.mock.method(fs, 'realpathSync', (file, ...args) => {
    const resolved = oldRealpath(file, ...args);
    if (!replaced && file === original.dir) {
      replaced = true;
      renameSync(ancestor, displaced);
      symlinkSync(alternateAncestor, ancestor);
    }
    return resolved;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(report, { message: 'TASK_KPI_LEDGER_UNAVAILABLE' }, 'must not disclose the replacement pilot');
    assert.equal(replaced, true);
    assert.deepEqual(readFileSync(path.join(displaced, 'pilot', 'runs.sqlite')), originalBytes);
    assert.deepEqual(readFileSync(alternate.filename), alternateBytes);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (replaced) { fs.unlinkSync(ancestor); renameSync(displaced, ancestor); }
  }
  assert.deepEqual(report().byVersion, []);
});

test('an acceptance before its mandatory submission cannot certify task effort', async (t) => {
  const { dir, at, reserve, start, submit, accept, release } = fixture(t);
  const bad = reserve(); start(bad);
  at(30); submit(bad);
  at(10); accept(bad); // Real verifier decision with a fixture clock reversal.
  const report = await reportInProcess(t, dir);
  process.env.MCP_AUDIT_LOG_PATH = path.join(dir, 'audit.jsonl');
  let current = midnight + 1;
  t.mock.method(Date, 'now', () => current);
  const log = (tool, id, ms) => {
    current = midnight + ms;
    return auditToolCall({ tool, args: { run_id: id }, clientId: writer,
      startedAtMs: current, result: { content: [] } });
  };
  await log('start_run', bad, 1);
  current = midnight + 20;
  const [beforeFinish] = report().byVersion;
  assert.equal(beforeFinish.effort.observedCallsPerAcceptedTask, null, 'mandatory submission is outside this cutoff');
  assert.deepEqual(beforeFinish.acceptanceCoverage, { n: 0, N: 1 });
  assert.deepEqual(beforeFinish.effort.finishCoverage, { n: 0, N: 0 });
  assert.deepEqual(beforeFinish.timeToAcceptMs, { n: 0, p50: null, p95: null });
  assert.equal(beforeFinish.inconsistentDecisionAttempts, 1);

  at(35); release(bad);
  at(40); const good = reserve(); start(good);
  at(45); submit(good);
  at(50); accept(good); release(good);
  await log('finish_run', bad, 30);
  await log('start_run', good, 40);
  await log('finish_run', good, 45);
  current = midnight + 60;
  const [mixed] = report().byVersion;
  assert.deepEqual(mixed.acceptanceCoverage, { n: 1, N: 2 });
  assert.deepEqual(mixed.timeToAcceptMs, { n: 1, p50: 10, p95: 10 });
  assert.equal(mixed.outcomes.unresolved, 1);
  assert.equal(mixed.inconsistentDecisionAttempts, 1);
  assert.deepEqual(mixed.effort.finishCoverage, { n: 2, N: 2 });
  assert.equal(mixed.effort.observedCallsPerAcceptedTask, null, 'retained calls do not repair an incoherent ledger decision');
});

test('a future verifier decision cannot change how a released task is classified at the cutoff', async (t) => {
  const { dir, at, reserve, start, submit, accept, release } = fixture(t);
  const id = reserve(); start(id);
  at(30); submit(id);
  at(40); accept(id);
  at(10); release(id); // The release timestamp is observed first after the wall clock recedes.

  const report = await reportInProcess(t, dir);
  let current = midnight + 20;
  t.mock.method(Date, 'now', () => current);
  const [beforeSubmission] = report().byVersion;
  assert.equal(beforeSubmission.outcomes.releaseOnly, 1, 'future decision cannot change the earlier release-only state');
  assert.equal(beforeSubmission.outcomes.unresolved, 0);
  assert.equal(beforeSubmission.outcomes.accepted, 0);
  assert.equal(beforeSubmission.inconsistentDecisionAttempts, 0);
  assert.deepEqual(beforeSubmission.effort.finishCoverage, { n: null, N: 0 });

  current = midnight + 35;
  const [beforeDecision] = report().byVersion;
  assert.equal(beforeDecision.outcomes.releaseOnly, 0);
  assert.equal(beforeDecision.outcomes.unresolved, 1);
  assert.equal(beforeDecision.outcomes.accepted, 0);
  assert.deepEqual(beforeDecision.effort.finishCoverage, { n: null, N: 1 });
});
