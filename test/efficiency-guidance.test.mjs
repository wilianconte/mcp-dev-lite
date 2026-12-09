import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-efficiency-'));
after(() => rm(root, { recursive: true, force: true }));
process.env.MCP_JOB_STORE_DIR = path.join(root, 'jobs');
const { tools } = await import('../dist/tools.js');
const tool = name => tools.find(entry => entry.name === name);
const textOf = result => result.content[0].text;
const offsetLabel = 'Paginacao incremental (offset positivo de stdout ou stderr)';

function assertEditGuidance(text) {
  assert.match(text, /Nenhuma alteracao foi gravada\./i);
  assert.match(text, /dicas? (?:retornadas?|do erro).*suficientes?/i);
  assert.match(text, /releia apenas as linhas afetadas/i);
  assert.match(text, /reenvie o lote completo(?: corrigido)?, incluindo os blocos validados/i);
}

function assertReadGuidance(text) {
  assert.match(text, /use as secoes validas/i);
  assert.match(text, /recupere apenas o item com falha/i);
  assert.match(text, /sucesso da chamada.*nao garante o sucesso de cada item/i);
}

function assertCommandGuidance(text) {
  assert.match(text, /(?:so |apenas )enquanto.*\brunning\b/i);
  assert.match(text, /\bterminal\b.*\b(?:encerra|encerre)\b.*\bstatus\b/i);
  assert.match(text, /(?:recuperar|ler) a saida.*(?:depois|posteriormente)/i);
  assert.match(text, /job_id.*\boffset=next_offset\b.*\bstderr_offset=next_stderr_offset\b.*quando.*(?:presente|retornado)/i);
  assert.match(text, /No poll_command, use wait_ms=60000\.\.180000 \(120000\.\.180000/i);
  assert.doesNotMatch(text, /start_command (?:seguido de|\+) poll_command/i);
}

function assertInstructions(instructions) {
  assertEditGuidance(instructions.match(/4\. EDICAO DE ARQUIVOS:.*/)[0]);
  assertReadGuidance(instructions.match(/3\. LEITURA DE ARQUIVOS:.*/)[0]);
  assertCommandGuidance(instructions.match(/5\. COMANDOS CURTOS VS LONGOS:.*/)[0]);
}

const catalogGuidance = {
  multi_edit_file: assertEditGuidance,
  read_files: assertReadGuidance,
  start_command: assertCommandGuidance,
  poll_command: assertCommandGuidance,
  run_command: text => assert.doesNotMatch(text, /start_command (?:seguido de|\+) poll_command/i),
};

for (const [name, check] of Object.entries(catalogGuidance)) {
  test(`local: orientacao de ${name} no catalogo`, () => check(tool(name).description));
}

test('local: orientacoes de initialize', async () => {
  assertInstructions(await readFile(new URL('../dist/server.js', import.meta.url), 'utf8'));
});

test('local: rotulo do KPI de offset', async () => {
  const monitor = await readFile(new URL('../dist/monitor.js', import.meta.url), 'utf8');
  assert.ok(monitor.includes(offsetLabel), 'o indicador inclui offsets positivos de stdout ou stderr');
});

for (const repeated of [false, true]) {
  const count = repeated ? 4 : 2;
  test(`local: lote de ${count} blocos e retomado integralmente pela dica`, async () => {
    const file = path.join(root, `batch-${count}.txt`);
    const original = Buffer.from('title=versão antiga\r\nmode=local\r\nmode=local\r\nfeature_mode=enabled\r\n');
    const edit = tool('multi_edit_file').handler;
    const edits = [
      { old_string: 'title=versão antiga', new_string: 'title=versão nova' },
      ...(repeated ? [
        { old_string: 'mode=local', new_string: 'mode=first' },
        { old_string: 'mode=local', new_string: 'mode=second' },
      ] : []),
      { old_string: 'feature_mode=disabled', new_string: 'feature_mode=archived' },
    ];
    await writeFile(file, original);

    let failure;
    await assert.rejects(edit({ path: file, edits }), error => {
      failure = error.message;
      assert.match(failure, new RegExp(`Blocos com falha: #${count}\\.`));
      assert.match(failure, new RegExp(`Edicao #${count} .*: old_string nao encontrado`));
      assert.match(failure, /Trecho similar encontrado proximo a linha 4/);
      return true;
    });
    assert.deepEqual(await readFile(file), original);
    const anchor = failure.match(/^\s+4 \| (feature_mode=enabled)\r?$/m)?.[1];
    assert.ok(anchor, 'a dica fornece a ancora exata para corrigir o ultimo bloco');
    edits.at(-1).old_string = anchor;
    const result = await edit({ path: file, edits });
    assert.match(textOf(result), new RegExp(`${count} bloco\\(s\\) aplicados, ${count} substituicao`));
    const modes = repeated ? 'mode=first\r\nmode=second' : 'mode=local\r\nmode=local';
    assert.deepEqual(await readFile(file), Buffer.from(`title=versão nova\r\n${modes}\r\nfeature_mode=archived\r\n`));

    assertEditGuidance(failure);
    assert.doesNotMatch(failure, /(?:reenvie|envie|repita)\s+(?:so|apenas|somente)\b/i);
  });
}

test('local: read_files conserva a secao valida quando outro item falha', async () => {
  const file = path.join(root, 'readable.txt');
  await writeFile(file, 'primeira\nsegunda\n');
  const result = await tool('read_files').handler({ files: [
    { path: file, offset: 2, limit: 1 },
    { path: path.join(root, 'missing.txt') },
  ] });
  assert.notEqual(result.isError, true);
  const [valid, failed] = textOf(result).split('\n\n=== [2/2] ');
  assert.match(valid, /segunda/);
  assert.doesNotMatch(valid, /primeira|status: error/);
  assert.match(failed, /missing\.txt ===\nstatus: error/);
});

test('local: start_command pode devolver resultado terminal sem poll', async () => {
  const result = await tool('start_command').handler({ command: 'printf concluido', cwd: root });
  assert.match(textOf(result), /^status: completed$/m);
  assert.match(textOf(result), /^exit_code: 0$/m);
  assert.match(textOf(result), /\nstdout:\nconcluido$/);
  assert.doesNotMatch(textOf(result), /^poll_hint:/m);
});

test('local: poll_command usa os dois cursores sem repetir saida e termina com o resultado', async () => {
  const ready = 'continue-job';
  const firstOut = 'stdout inicial';
  const firstErr = 'stderr inicial mais longo';
  const command = `printf '${firstOut}'; printf '${firstErr}' >&2; ` +
    `while [ ! -f ${ready} ]; do sleep 0.02; done; printf 'stdout final'; printf 'stderr final' >&2`;
  const started = textOf(await tool('start_command').handler({ command, cwd: root, wait_ms: 800, timeout_ms: 10_000 }));
  try {
    assert.match(started, /^status: running$/m);
    assert.match(started, /\nstdout:\nstdout inicial\nstderr:\nstderr inicial mais longo$/);
    const jobId = started.match(/^job_id: (\S+)$/m)?.[1];
    assert.ok(jobId);
    const offset = Number(started.match(/^next_offset: (\d+)$/m)?.[1]);
    const stderrOffset = Number(started.match(/^next_stderr_offset: (\d+)$/m)?.[1]);
    assert.equal(offset, firstOut.length);
    assert.equal(stderrOffset, firstErr.length);

    await writeFile(path.join(root, ready), '');
    const finished = textOf(await tool('poll_command').handler({
      job_id: jobId, offset, stderr_offset: stderrOffset, wait_ms: 60_000,
    }));
    assert.match(finished, /^status: completed$/m);
    assert.match(finished, /\nstdout:\nstdout final\nstderr:\nstderr final$/);
    assert.doesNotMatch(finished, /^poll_hint:/m);
    // Explicit retrieval of completed output remains permitted, independently of status polling.
    const reread = textOf(await tool('poll_command').handler({ job_id: jobId, offset: 0, stderr_offset: 0, wait_ms: 0 }));
    assert.match(reread, /^status: completed$/m);
    assert.match(reread, /\nstdout:\nstdout inicialstdout final\nstderr:\nstderr inicial mais longostderr final$/);
  } finally {
    await writeFile(path.join(root, ready), '');
  }
});

test('HTTP: initialize e tools/list autenticados e rotulo do painel em loopback', { timeout: 15_000 }, async t => {
  const listener = createServer();
  const listening = once(listener, 'listening');
  listener.listen(0, '127.0.0.1');
  await listening;
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));
  const base = `http://127.0.0.1:${port}`;
  const token = 'synthetic-efficiency-guidance-token';
  const headers = { Authorization: `Bearer ${token}` };
  const child = spawn(process.execPath, ['dist/server.js'], {
    env: {
      HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: base, MCP_AUTH_TOKEN: token,
      MCP_DATA_DIR: path.join(root, 'http-data'), MCP_AUDIT_LOG_PATH: path.join(root, 'http-audit.jsonl'),
      MCP_JOB_STORE_DIR: path.join(root, 'http-jobs'),
    },
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await fetch(`${base}/health`).catch(() => undefined))?.ok) break;
    assert.equal(child.exitCode, null, 'servidor saiu antes de ficar pronto');
    await delay(25);
  }

  const client = new Client({ name: 'efficiency-guidance-test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers } });
  try {
    await client.connect(transport);
    assertInstructions(client.getInstructions());
    const { tools: listed } = await client.listTools();
    for (const [name, check] of Object.entries(catalogGuidance)) {
      check(listed.find(entry => entry.name === name).description);
    }
    const panel = await fetch(`${base}/logs`, { headers, redirect: 'error' });
    assert.equal(panel.status, 200);
    const html = await panel.text();
    assert.ok(html.includes(offsetLabel));
    const tab = html.match(/<button id="tab-btn-transactions"[^>]*>([\s\S]*?)<\/button>/);
    assert.ok(tab, 'a mesma aba de transacoes continua no painel');
    assert.equal(tab[1].match(/<span>([^<]*)<\/span>/)?.[1], 'Execucoes');
    assert.match(tab[0], /aria-controls="tab-panel-transactions"/);
    assert.match(tab[1], /id="tx-count-badge"/);
  } finally {
    await client.close();
  }
});
