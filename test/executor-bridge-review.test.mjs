import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openRunStore } from '../dist/run-pilot.js';

const DAY = 86_400_000;
const epoch = Date.UTC(2026, 9, 1, 12);
const window = ['2026-10-01', '2026-10-02'];
const writer = 'review-fixture-oauth';
const snapshot = () => ({ sha256: 'a'.repeat(64), modules: ['plan'] });
const report = { report_kind: 'executor', status: 'ok', summary: 'Synthetic review receipt', evidenceRefs: ['fixture'] };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'xico-bridge-review-'));
  const path = join(dir, 'runs.sqlite');
  const handles = [];
  let now = epoch;
  const open = executorBridge => {
    const db = openRunStore(path, () => now, { executorBridge });
    handles.push(db);
    return db;
  };
  const run = () => ({ runId: randomUUID(), taskId: 'review-fixture', bindingId: 'fixture-binding',
    chatUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab',
    writer, deadlineMs: now + 600_000 });
  const cliKpis = () => {
    const proc = spawnSync(process.execPath, ['dist/run-pilot-cli.js', 'kpis', ...window], {
      env: { ...process.env, MCP_RUN_PILOT_DATA_DIR: dir, MCP_EXECUTOR_BRIDGE: 'false' }, encoding: 'utf8',
    });
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  };
  t.after(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, open, run, cliKpis, advance: ms => { now += ms; } };
}

function reportExecutor(db, id) {
  db.recordDelivery(id, 'confirmed', id);
  db.start(id, writer);
  db.finish(id, writer, report);
}

function acceptCatalog(db, id) {
  db.recordDelivery(id, 'confirmed', id);
  db.start(id, writer);
  const { receipt, modules } = db.listModules(id, writer);
  db.finish(id, writer, { status: 'ok', readReceipt: receipt, modules });
  assert.equal(db.verify(id).validation, 'accepted');
  db.release(id, 'operator_reconciled');
}

test('prazo de verificação do catálogo não sinaliza falso atraso em relato pontual do executor', t => {
  const { open, run, advance } = fixture(t);
  const db = open(true);
  const v = run();
  db.reserveExecutor(v);
  reportExecutor(db, v.runId);
  advance(120_000);
  assert.equal(db.status(v.runId).waiting, 'result_reported');
  assert.equal(db.status(v.runId).alerts.verificationOverdue, false);
  assert.equal(db.kpis(...window)[0].deadlineExceeded, 0);
  db.release(v.runId, 'operator_reconciled');
  advance(31 * DAY);
  assert.equal(db.status(v.runId).alerts.verificationOverdue, false);
  assert.equal(db.retention(true).rawRuns, 1);
  assert.equal(db.kpis(...window)[0].deadlineExceeded, 0);
});

test('coortes de catálogo e executor são distintas no CLI antes e depois do expurgo, inclusive rollup v1', t => {
  const { open, run, advance, cliKpis } = fixture(t);
  const old = open(false);
  const initial = run();
  old.reserve(initial, snapshot);
  acceptCatalog(old, initial.runId);
  advance(31 * DAY);
  assert.equal(old.retention(true).rawRuns, 1);
  advance(-31 * DAY);
  const db = open(true);
  for (let i = 0; i < 19; i++) {
    const v = run();
    db.reserveExecutor(v);
    reportExecutor(db, v.runId);
    db.release(v.runId, 'operator_reconciled');
  }
  const before = cliKpis();
  assert.equal(before.daily.length, 2);
  const cat = before.byVersion.find(x => x.kind === 'catalog');
  const exec = before.byVersion.find(x => x.kind === 'executor');
  assert.ok(cat && exec);
  assert.equal(cat.counts.runs, 1);
  assert.equal(cat.rates.acceptedPerRun, 1);
  assert.equal(cat.sampleReady, false);
  assert.equal(exec.counts.runs, 19);
  assert.equal(exec.rates.acceptedPerRun, null);
  assert.equal(exec.sampleReady, null);
  advance(31 * DAY);
  assert.equal(db.retention(true).rawRuns, 19);
  assert.deepEqual(cliKpis(), before);
});

test('reinício com flag desligada mantém reserva até reconciliação local com opt-in', t => {
  const { open, run } = fixture(t);
  const db = open(true);
  const v = run();
  db.reserveExecutor(v);
  const off = open(false);
  assert.equal(off.active().runId, v.runId);
  assert.equal(off.writerIsReserved(writer), true);
  assert.throws(() => off.start(v.runId, writer), /EXECUTOR_BRIDGE_DISABLED/);
  assert.throws(() => off.reserve(run(), snapshot), /CHAT_RESERVED/);
  assert.throws(() => off.release(v.runId, 'operator_reconciled'), /EXECUTOR_BRIDGE_DISABLED/);
  open(true).release(v.runId, 'operator_reconciled');
  assert.equal(off.writerIsReserved(writer), false);
  const next = run();
  off.reserve(next, snapshot);
  acceptCatalog(off, next.runId);
});

test('expurgo remove fisicamente registros de checkpoints do SQLite sintético', t => {
  const { path, open, run, advance } = fixture(t);
  const db = open(true);
  const v = run();
  db.reserveExecutor(v);
  db.start(v.runId, writer);
  db.progress(v.runId, writer, { seq: 1, stage: 'analysis', state: 'in_progress' });
  db.release(v.runId, 'operator_reconciled');
  const reader = new DatabaseSync(path, { readOnly: true });
  t.after(() => reader.close());
  const count = () => reader.prepare('SELECT count(*) AS n FROM run_progress WHERE run_id=?').get(v.runId).n;
  assert.equal(count(), 1);
  advance(31 * DAY);
  assert.equal(db.retention(true).rawRuns, 1);
  assert.equal(count(), 0);
});
