import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRunStore } from '../dist/run-pilot.js';

const base = Date.UTC(2026, 9, 1, 12);
const DAY = 86_400_000;
const writer = 'fixture-oauth-executor';
const chatUrl = 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-fixture/c/01234567-abcd-4123-a123-0123456789ab';
const result = { report_kind: 'executor', status: 'ok', summary: 'Resultado sintético', evidenceRefs: ['commit:abc123'] };
const progress = { seq: 1, stage: 'analysis', state: 'in_progress', evidenceRef: 'check-1' };

function setup(t, enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'xico-bridge-'));
  const dbPath = join(dir, 'runs.sqlite');
  const openStores = [];
  let now = base;
  const open = (flag = enabled) => {
    const db = openRunStore(dbPath, () => now, { executorBridge: flag });
    openStores.push(db); return db;
  };
  const db = open();
  t.after(() => { for (const handle of openStores.reverse()) handle.close(); rmSync(dir, {recursive:true,force:true}); });
  const v = { runId: randomUUID(), taskId: 'fixture-task', bindingId: 'fixture-binding', chatUrl, writer, deadlineMs: base + 600_000 };
  return { db, open, v, setNow: x => { now = x; } };
}

const catalog = () => ({ sha256:'a'.repeat(64), modules:['plan'] });

test('ponte desativada por padrão não permite reserva de executor; catálogo continua funcionando após abertura com a ponte', (t) => {
  const { db, open, v } = setup(t, false);
  assert.throws(() => db.reserveExecutor(v), /EXECUTOR_BRIDGE_DISABLED/);
  db.reserve(v, catalog);
  db.start(v.runId, writer); db.recordDelivery(v.runId, 'confirmed', 'catalog-event');
  const migrated = open(true);
  assert.equal(migrated.status(v.runId).kind, 'catalog');
  assert.throws(() => migrated.progress(v.runId, writer, progress), /RUN_KIND_MISMATCH/);
  const read = migrated.listModules(v.runId, writer);
  migrated.finish(v.runId, writer, { status:'ok', readReceipt:read.receipt, modules:['plan'] });
  assert.equal(migrated.verify(v.runId).validation, 'accepted');
});

test('checkpoint tem recibo estável, sequência e isolamento por consumidor, sem renovar deadline', (t) => {
  const { db, open, v, setNow } = setup(t);
  const id = v.runId;
  db.reserveExecutor(v);
  assert.throws(() => db.progress(id, writer, progress), /START_REQUIRED/);
  assert.throws(() => db.start(id, 'other-oauth'), /RUN_NOT_AVAILABLE/);
  db.start(id, writer);
  assert.throws(() => db.progress(id, 'other-oauth', progress), /RUN_NOT_AVAILABLE/);
  assert.throws(() => db.progress(id, writer, { ...progress, seq: 2 }), /PROGRESS_SEQUENCE/);
  setNow(base+10_000);
  const first = db.progress(id, writer, progress);
  assert.match(first.receipt, /^[a-f0-9-]{36}$/);
  assert.equal(first.seq,1);
  setNow(base+20_000);
  const restart = open();
  assert.deepEqual(restart.progress(id, writer, progress),first);
  assert.equal(restart.status(id).latestProgress.recordedAtMs,base+10_000);
  assert.equal(restart.status(id).deadlineMs,v.deadlineMs);
  assert.throws(() => restart.progress(id, writer, { ...progress, evidenceRef:'changed' }), /PROGRESS_CONFLICT/);
  assert.throws(() => restart.progress(id, writer, { ...progress, seq:2 }), /PROGRESS_UNCHANGED/);
  const second = restart.progress(id, writer, { ...progress, seq:2, stage:'verification', evidenceRef:'check-2' });
  assert.notEqual(second.receipt,first.receipt);
  assert.equal(restart.status(id).latestProgress.seq,2);
});

test('relato do executor tem entrega e aceite separados; retry mantém recibo e não permite conflito', (t) => {
  const { db, open, v } = setup(t);
  const id = v.runId;
  db.reserveExecutor(v); db.start(id, writer);
  assert.throws(() => db.listModules(id, writer), /RUN_KIND_MISMATCH/);
  assert.throws(() => db.finish(id, writer, { status:'ok', readReceipt:randomUUID(), modules:['plan'] }), /RUN_KIND_MISMATCH/);
  assert.throws(() => db.finish(id, writer, { ...result, summary:'á'.repeat(4000) }));
  const receipt = db.finish(id, writer, result);
  assert.match(receipt.receipt,/^[a-f0-9-]{36}$/);
  const restart = open();
  assert.deepEqual(restart.finish(id, writer, result),receipt);
  assert.throws(() => restart.finish(id, writer, { ...result, summary:'outro' }), /RESULT_CONFLICT/);
  assert.equal(restart.status(id).waiting,'result_waiting_for_delivery');
  assert.equal(restart.status(id).result.value.summary,result.summary);
  assert.throws(() => restart.verify(id), /DELIVERY_NOT_CONFIRMED/);
  restart.recordDelivery(id,'confirmed','executor-event');
  assert.equal(restart.status(id).waiting,'result_reported');
  assert.throws(() => restart.verify(id), /EXECUTOR_REVIEW_REQUIRED/);
  assert.equal(restart.status(id).validation,null);
  assert.throws(() => restart.progress(id,writer,progress), /RUN_ALREADY_REPORTED/);
});

test('tentativa expirada ou liberada não publica novidade nem interfere na seguinte', (t) => {
  const { db, v, setNow } = setup(t);
  const id = v.runId; db.reserveExecutor(v); db.start(id,writer);
  setNow(v.deadlineMs);
  assert.throws(() => db.progress(id,writer,progress), /RUN_EXPIRED/);
  assert.throws(() => db.finish(id,writer,result), /RUN_EXPIRED/);
  const next = { ...v, runId:randomUUID(), deadlineMs:v.deadlineMs+600_000 };
  assert.throws(() => db.reserveExecutor(next), /CHAT_RESERVED/);
  db.release(id,'operator_reconciled'); db.reserveExecutor(next);
  assert.throws(() => db.progress(id,writer,progress), /RUN_NOT_AVAILABLE/);
  assert.throws(() => db.finish(id,writer,result), /RUN_NOT_AVAILABLE/);
  assert.equal(db.status(next.runId).latestProgress,null);
});

test('expurgo efetivo remove a trilha do executor e preserva agregados', (t) => {
  const { db, v, setNow } = setup(t);
  const id=v.runId; db.reserveExecutor(v); db.start(id,writer); db.progress(id,writer,progress);
  db.finish(id,writer,{report_kind:'executor',status:'blocked',code:'source_unavailable',summary:'Fonte sintética indisponível'});
  db.release(id,'operator_reconciled'); setNow(base+31*DAY);
  const before=db.kpis('2026-10-01','2026-10-02');
  assert.equal(before[0].blocked,1);
  assert.equal(db.retention(true).rawRuns,1);
  assert.throws(() => db.status(id),/RUN_NOT_FOUND/);
  assert.deepEqual(db.kpis('2026-10-01','2026-10-02'),before);
});
