import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContextArchiveStore } from '../dist/context-archive.js';
import { McpMonitor } from '../dist/monitor.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-archive-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'context-archives.json'), store: new ContextArchiveStore(dir) };
}

test('capacity preserves all flags and permits idempotent repeats and reuse of a restored slot', async t => {
  const { dir, file, store } = await fixture(t);
  assert.deepEqual(store.list(), []);
  const monitor = new McpMonitor();
  assert.equal(monitor.updateContextArchive(store, 'restore', 'absent'), 'unchanged');
  assert.deepEqual(await readdir(dir), []);
  const seed = Array.from({ length: 1024 }, (_, i) => ({ contextId: `saved-${i}`, archivedAtMs: 123 }));
  const original = JSON.stringify({ version: 1, archived: seed });
  await writeFile(file, original, { mode: 0o600 });
  monitor.registerSession({ sessionId: 'test', contextId: 'new', authType: 'static' });
  assert.equal(monitor.updateContextArchive(store, 'archive', 'saved-0'), 'unchanged');
  assert.equal(monitor.updateContextArchive(store, 'archive', 'new'), 'capacity');
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(monitor.updateContextArchive(store, 'restore', 'saved-0'), 'changed');
  assert.equal(monitor.updateContextArchive(store, 'archive', 'new'), 'changed');
  const replay = new ContextArchiveStore(dir).list();
  assert.equal(replay.length, 1024);
  assert.equal(replay[0].contextId, 'new');
  assert.ok(replay[0].archivedAtMs >= 123);
  assert.deepEqual(replay.slice(1), seed.slice(1).sort((a, b) => a.contextId < b.contextId ? -1 : 1));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ['context-archives.json']);
});

test('an unconfirmed directory sync cannot become a false success on an idempotent retry', async t => {
  const { dir, file, store } = await fixture(t);
  const sync = fs.fsyncSync;
  let failDirectorySync = true;
  const spy = t.mock.method(fs, 'fsyncSync', fd => {
    if (failDirectorySync && fs.fstatSync(fd).isDirectory()) {
      throw Object.assign(new Error('fixture directory sync failure'), { code: 'EIO' });
    }
    return sync(fd);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const update = instance => instance.update('archive', 'exact', () => undefined);
  assert.throws(() => update(store), /fixture directory sync failure/);
  const tentative = await readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(tentative).archived.map(row => row.contextId), ['exact']);
  assert.throws(() => store.list(), /fixture directory sync failure/);
  assert.throws(() => new ContextArchiveStore(dir).list(), /fixture directory sync failure/);
  assert.throws(() => update(store), /fixture directory sync failure/);
  assert.throws(() => update(new ContextArchiveStore(dir)), /fixture directory sync failure/);
  failDirectorySync = false;
  assert.equal(update(store), 'unchanged');
  assert.equal(await readFile(file, 'utf8'), tentative, 'the original timestamp is unchanged');
  assert.equal(store.list().length, 1);
});

test('temporarily moving the directory during the file lookup cannot hide a persisted archive', async t => {
  const { dir, store } = await fixture(t);
  assert.equal(store.update('archive', 'exact', () => undefined), 'changed');
  const expected = store.list();
  const lookup = fs.lstatSync;
  const moved = dir + '.offline';
  let interruptions = 0;
  const spy = t.mock.method(fs, 'lstatSync', (name, options) => {
    if (!String(name).endsWith('/context-archives.json')) return lookup(name, options);
    interruptions++;
    fs.renameSync(dir, moved);
    try { return lookup(name, options); }
    finally { fs.renameSync(moved, dir); }
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(store.list(), expected);
    assert.equal(store.update('restore', 'exact', () => undefined), 'changed');
    assert.equal(interruptions, 2);
  } finally {
    spy.mock.restore(); syncBuiltinESMExports();
  }
  assert.deepEqual(store.list(), []);
});

test('unexpected archive state is rejected without changing its bytes', async t => {
  const { dir, file, store } = await fixture(t);
  const valid = { contextId: 'saved', archivedAtMs: 123 };
  const invalid = [
    '{',
    JSON.stringify({ version: 2, archived: [] }),
    JSON.stringify({ version: 1, archived: [valid, valid] }),
    JSON.stringify({ version: 1, archived: [{ ...valid, contextId: 'saved\n' }] }),
    JSON.stringify({ version: 1, archived: [{ ...valid, archivedAtMs: -1 }] }),
    JSON.stringify({ version: 1, archived: [{ ...valid, tool: 'read_file' }] }),
    JSON.stringify({ version: 1, archived: Array.from({ length: 1025 }, (_, i) => ({ ...valid, contextId: `saved-${i}` })) }),
    ' '.repeat(1024 * 1024) + JSON.stringify({ version: 1, archived: [] }),
  ];
  for (const bytes of invalid) {
    await writeFile(file, bytes, { mode: 0o600 });
    assert.throws(() => store.list());
    assert.throws(() => new McpMonitor().updateContextArchive(store, 'restore', 'saved'));
    assert.equal(await readFile(file, 'utf8'), bytes);
  }
  await rm(file);
  const other = path.join(dir, 'other.json');
  const bytes = JSON.stringify({ version: 1, archived: [] });
  await writeFile(other, bytes, { mode: 0o600 });
  await symlink(other, file);
  assert.throws(() => store.list());
  assert.equal(await readFile(other, 'utf8'), bytes);
  await rm(file);
  await mkdir(file);
  assert.throws(() => store.list());
});

test('archive guard uses admitted calls outside the global ring and allows subsequent calls', async t => {
  const { store } = await fixture(t);
  const monitor = new McpMonitor(1);
  const args = { tool: 'read_file', args: {}, contextId: 'exact' };
  const first = monitor.startToolCall(args);
  monitor.recordEvent({ category: 'mcp', event: 'fixture', contextId: 'exact-other' });
  assert.ok(monitor.getSnapshot().transactions.every(row => row.id !== first));
  assert.equal(monitor.updateContextArchive(store, 'archive', 'exact'), 'running');
  assert.deepEqual(store.list(), []);
  monitor.finishToolCall(first, {});
  const refused = monitor.startToolCall({ ...args, admitted: false });
  assert.equal(monitor.updateContextArchive(store, 'archive', 'exact'), 'changed');
  monitor.finishToolCall(refused, { error: 'CONTEXT_MISMATCH' });
  const flag = store.list();
  const next = monitor.startToolCall(args);
  assert.equal(monitor.updateContextArchive(store, 'archive', 'exact'), 'unchanged');
  assert.equal(monitor.getContextExecutions('exact').running.length, 1);
  monitor.finishToolCall(next, {});
  assert.deepEqual(store.list(), flag);
  assert.equal(monitor.getContextExecutions('exact').completed.length, 2);
  assert.equal(monitor.getSnapshot().transactions[0].id, next);
});
