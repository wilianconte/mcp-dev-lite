import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compactAuditFiles, expiredAuditVersions } from '../dist/audit-retention.js';

test('expurgo simula, preserva os registros retidos e e idempotente nas duas geracoes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-retention-'));
  const file = path.join(dir, 'audit.jsonl');
  const row = (version, timestamp = '2026-11-25T12:00:00Z') => JSON.stringify({
    event: 'mcp.tool_call', timestamp, tool: 'read_file', version,
  }) + '\n';
  try {
    const remove = row('1.5.4') + row(undefined, '2026-11-01T00:00:00Z');
    const keep = row('1.5.18') + row('1.5.17') + row('1.5.16') + row('1.5.15') + row('1.5.14') + row('1.5.13') + row('1.5.12') + row('1.5.11') + row('1.5.10') + row('1.5.9') + row('1.5.5') + row('9.0.0') + row(undefined) + '{invalid}\n';
    await writeFile(file, remove + keep);
    await writeFile(file + '.1', remove);
    const expired = expiredAuditVersions(10);
    const preview = await compactAuditFiles(file, expired, false);
    assert.deepEqual(preview.map(r => r.removed), [2, 2]);
    assert.equal(await readFile(file, 'utf8'), remove + keep);
    assert.deepEqual(await compactAuditFiles(file, expired, true), preview);
    assert.equal(await readFile(file, 'utf8'), keep);
    assert.equal(await readFile(file + '.1', 'utf8'), '');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual((await compactAuditFiles(file, expired, true)).map(r => r.removed), [0, 0]);
    assert.throws(() => expiredAuditVersions(1));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
