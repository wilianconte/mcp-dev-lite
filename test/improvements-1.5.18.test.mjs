import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-v1518-'));
after(() => rm(root, { recursive: true, force: true }));
const jobsDir = path.join(root, 'jobs');
process.env.MCP_JOB_STORE_DIR = jobsDir;

const { tools } = await import('../dist/tools.js');
const { McpMonitor } = await import('../dist/monitor.js');
const { MCP_SERVER_VERSION } = await import('../dist/version.js');

const tool = (name) => tools.find((entry) => entry.name === name);
const textOf = (result) => result.content[0].text;

test('v1.5.18: multi_edit_file com 5 alteracoes, trechos repetidos e ultimo bloco ausente mantem arquivo intacto e aplica apos correcao', async () => {
  const file = path.join(root, 'five-edits.conf');
  const original = [
    '# Configuracao',
    'service_name=alpha',
    'worker_mode=standby',
    'worker_mode=standby',
    'retry_limit=3',
    'audit_state=enabled',
    '',
  ].join('\n');
  await writeFile(file, original, 'utf8');

  const edits = [
    { old_string: 'service_name=alpha', new_string: 'service_name=omega' },
    { old_string: 'worker_mode=standby', new_string: 'worker_mode=primary' },
    { old_string: 'worker_mode=standby', new_string: 'worker_mode=replica' },
    { old_string: 'retry_limit=3', new_string: 'retry_limit=5' },
    { old_string: 'audit_state=disabled', new_string: 'audit_state=strict' },
  ];

  let errMsg = '';
  await assert.rejects(tool('multi_edit_file').handler({ path: file, edits }), (err) => {
    errMsg = err.message;
    assert.match(errMsg, /Blocos com falha: #5\./);
    assert.match(errMsg, /Resumo do lote: edicoes #1, #2, #3, #4 validadas OK/);
    assert.match(errMsg, /audit_state=enabled/);
    return true;
  });

  // Arquivo permanece intacto apos falha do ultimo bloco
  assert.equal(await readFile(file, 'utf8'), original);

  // Corrige o ultimo bloco e reenvia o lote completo
  edits[4].old_string = 'audit_state=enabled';
  const res = await tool('multi_edit_file').handler({ path: file, edits });
  assert.match(textOf(res), /5 bloco\(s\) aplicados, 5 substituicao\(oes\) no total, 7 linhas no arquivo/);
  assert.equal(
    await readFile(file, 'utf8'),
    [
      '# Configuracao',
      'service_name=omega',
      'worker_mode=primary',
      'worker_mode=replica',
      'retry_limit=5',
      'audit_state=strict',
      '',
    ].join('\n'),
  );
});

test('v1.5.18: git_overview expoe upstream, ahead_behind, recent_commits e sugere subdiretorios Git quando fora de repo', async () => {
  const workspace = path.join(root, 'git-ws');
  const bareRemote = path.join(workspace, 'remote.git');
  const cloneDir = path.join(workspace, 'app-repo');
  await mkdir(workspace, { recursive: true });

  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bareRemote]);
  execFileSync('git', ['clone', '-q', bareRemote, cloneDir]);
  const git = (...args) => execFileSync('git', ['-C', cloneDir, ...args], { encoding: 'utf8' }).trim();
  git('checkout', '-q', '-b', 'main');
  await writeFile(path.join(cloneDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  git('add', 'index.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'feat: commit inicial');
  git('push', '-q', '-u', 'origin', 'main');

  await writeFile(path.join(cloneDir, 'index.ts'), 'export const v = 2;\n', 'utf8');
  git('add', 'index.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'feat: segundo commit local');

  const overview = JSON.parse(
    textOf(await tool('git_overview').handler({ path: cloneDir, recent_commits: 2 })),
  );
  assert.equal(overview.branch, 'main');
  assert.equal(overview.upstream, 'origin/main');
  assert.deepEqual(overview.ahead_behind, { ahead: 1, behind: 0 });
  assert.equal(overview.recent_commits.length, 2);
  assert.equal(overview.recent_commits[0].subject, 'feat: segundo commit local');
  assert.equal(overview.recent_commits[1].subject, 'feat: commit inicial');

  // Diretorio pai fora de repo Git sugere os repositorios filhos
  const nonGitParent = path.join(root, 'parent-non-git');
  const childRepo = path.join(nonGitParent, 'sub-service');
  await mkdir(childRepo, { recursive: true });
  execFileSync('git', ['init', '-q', childRepo]);
  await assert.rejects(
    tool('git_overview').handler({ path: nonGitParent }),
    /nao e um repositorio Git.*Subdiretorios Git encontrados.*sub-service/,
  );
});

test('v1.5.18: run_command isola MCP_AUTH_TOKEN e OAUTH_APPROVAL_PASSWORD dos subprocessos mesmo em modo full', async () => {
  const prevToken = process.env.MCP_AUTH_TOKEN;
  const prevApproval = process.env.OAUTH_APPROVAL_PASSWORD;
  const prevCustom = process.env.CUSTOM_DEV_FLAG;
  const prevMode = process.env.MCP_COMMAND_ENV_MODE;
  process.env.MCP_AUTH_TOKEN = 'secret-mcp-token-value';
  process.env.OAUTH_APPROVAL_PASSWORD = 'secret-oauth-password-value';
  process.env.CUSTOM_DEV_FLAG = 'preserve-me';
  delete process.env.MCP_COMMAND_ENV_MODE;
  try {
    const res = await tool('run_command').handler({
      command: 'printf "auth=%s|oauth=%s|dev=%s" "${MCP_AUTH_TOKEN:-empty}" "${OAUTH_APPROVAL_PASSWORD:-empty}" "${CUSTOM_DEV_FLAG:-empty}"',
      cwd: root,
    });
    const out = textOf(res);
    assert.match(out, /auth=empty\|oauth=empty\|dev=preserve-me/);
    assert.doesNotMatch(out, /secret-mcp-token-value|secret-oauth-password-value/);
  } finally {
    if (prevToken === undefined) delete process.env.MCP_AUTH_TOKEN;
    else process.env.MCP_AUTH_TOKEN = prevToken;
    if (prevApproval === undefined) delete process.env.OAUTH_APPROVAL_PASSWORD;
    else process.env.OAUTH_APPROVAL_PASSWORD = prevApproval;
    if (prevCustom === undefined) delete process.env.CUSTOM_DEV_FLAG;
    else process.env.CUSTOM_DEV_FLAG = prevCustom;
    if (prevMode === undefined) delete process.env.MCP_COMMAND_ENV_MODE;
    else process.env.MCP_COMMAND_ENV_MODE = prevMode;
  }
});

test('v1.5.18: job persistido em running cujo PID morreu durante restart nao reporta exit_code 0 falso', async () => {
  await mkdir(jobsDir, { recursive: true, mode: 0o700 });
  const fakeJobId = '11111111-2222-4333-8444-555555555555';
  const deadSnapshot = {
    id: fakeJobId,
    command: 'npm test',
    cwd: root,
    pid: 999_999_991,
    startedAtMs: Date.now() - 5_000,
    status: 'running',
    exitCode: null,
    stdout: 'parcial...',
    stderr: '',
    capturedBytes: 10,
    timedOut: false,
    maxBufferExceeded: false,
    killedByUser: false,
  };
  const snapFile = path.join(jobsDir, `${fakeJobId}.json`);
  await writeFile(snapFile, JSON.stringify(deadSnapshot), { mode: 0o600 });
  await chmod(snapFile, 0o600);

  const polled = textOf(await tool('poll_command').handler({ job_id: fakeJobId, wait_ms: 0 }));
  assert.match(polled, /^status: killed$/m);
  assert.match(polled, /^exit_code: unknown_after_restart$/m);
  assert.match(polled, /^poll_complete: true/m);
  assert.doesNotMatch(polled, /^exit_code: 0/m);
});

test('v1.5.18: search_code suporta padroes multiline com \\n automaticamente', async () => {
  const sample = path.join(root, 'multiline.ts');
  await writeFile(sample, 'function alpha() {\n  return 42;\n}\n', 'utf8');

  const resLiteralNewline = await tool('search_code').handler({
    pattern: 'function alpha\\(\\) \\{\n  return 42;',
    path: sample,
  });
  assert.match(textOf(resLiteralNewline), /exit_code: 0/);
  assert.match(textOf(resLiteralNewline), /mode: regex_multiline/);
  assert.match(textOf(resLiteralNewline), /function alpha/);

  const resEscapedNewline = await tool('search_code').handler({
    pattern: 'function alpha\\(\\) \\{\\n  return 42;',
    path: sample,
  });
  assert.match(textOf(resEscapedNewline), /exit_code: 0/);
  assert.match(textOf(resEscapedNewline), /mode: regex_multiline/);
  assert.match(textOf(resEscapedNewline), /function alpha/);
});

test('v1.5.18: McpMonitor contabiliza aderencia real ao cursor quando next_offset anterior e 0 vs >0', () => {
  const monitor = new McpMonitor(20);
  const runCall = (toolName, args, text) => {
    const id = monitor.startToolCall({ tool: toolName, args });
    monitor.finishToolCall(id, { result: { content: [{ type: 'text', text }] } });
  };

  const jobSilent = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  runCall('start_command', { command: 'cmd > out.log' }, `job_id: ${jobSilent}\nstatus: running\nexit_code: running\nnext_offset: 0\nstdout: (vazio)`);
  // next_offset era 0 -> offset: 0 no poll e aderente!
  runCall('poll_command', { job_id: jobSilent, offset: 0, wait_ms: 60000 }, `job_id: ${jobSilent}\nstatus: completed\nexit_code: 0\nnext_offset: 0\nstdout: (vazio)`);

  const jobVerbose = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  runCall('start_command', { command: 'build' }, `job_id: ${jobVerbose}\nstatus: running\nexit_code: running\nnext_offset: 120\nstdout:\ninicio`);
  // next_offset era 120 -> offset: 0 NAO e aderente!
  runCall('poll_command', { job_id: jobVerbose, offset: 0, wait_ms: 60000 }, `job_id: ${jobVerbose}\nstatus: running\nexit_code: running\nnext_offset: 240\nstdout:\ninicio+meio`);
  // offset: 240 -> aderente!
  runCall('poll_command', { job_id: jobVerbose, offset: 240, wait_ms: 60000 }, `job_id: ${jobVerbose}\nstatus: completed\nexit_code: 0\nnext_offset: 300\nstdout:\nfim`);

  const p = monitor.getKpiReport(undefined, 'none').current.polling;
  assert.equal(p.incrementalOffsetPolls, 1);
  assert.equal(p.cursorComparablePolls, 3);
  assert.equal(p.cursorAlignedPolls, 2);
  assert.equal(p.cursorAlignedPct, 66.7);
});

test('v1.5.18 HTTP: painel em modo run-pilot-shared registra HTTP 401 no stderr e no historico sem afetar KPIs, preservando baseline v1.5.17', { timeout: 15_000 }, async (t) => {
  const listener = createServer();
  const listening = once(listener, 'listening');
  listener.listen(0, '127.0.0.1');
  await listening;
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((err) => (err ? reject(err) : resolve())));

  const base = `http://127.0.0.1:${port}`;
  const token = 'test-operator-static-token-1518';
  const approval = 'test-oauth-approval-password-1518';
  const dataDir = path.join(root, 'pilot-shared-data');
  const pilotDir = path.join(root, 'pilot-shared-runs');
  const auditFile = path.join(dataDir, 'audit.jsonl');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(pilotDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  await chmod(pilotDir, 0o700);

  // Pre-popula 2 chamadas da versao anterior (1.5.17) para validar baseline intacta e nova versao zerada
  const priorLine = JSON.stringify({
    timestamp: new Date(Date.now() - 30_000).toISOString(),
    version: '1.5.17',
    event: 'mcp.tool_call',
    tool: 'git_overview',
    context_id: 'ctx-prev-1517',
    duration_ms: 45,
    args: { path: '/tmp' },
    result: { is_error: false, outcome: 'success', content_types: ['text'], text_chars: 120, image_base64_chars: 0 },
  });
  await writeFile(auditFile, `${priorLine}\n${priorLine}\n`, { mode: 0o600 });

  let stderrLog = '';
  const child = spawn(process.execPath, ['dist/server.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_URL: base,
      MCP_AUTH_TOKEN: token,
      OAUTH_APPROVAL_PASSWORD: approval,
      MCP_DATA_DIR: dataDir,
      MCP_AUDIT_LOG_PATH: auditFile,
      MCP_RUN_PILOT_SHARED: 'true',
      MCP_RUN_PILOT_DATA_DIR: pilotDir,
      MCP_JOB_STORE_DIR: path.join(root, 'http-jobs'),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    stderrLog += chunk.toString('utf8');
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
  });

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await fetch(`${base}/health`).catch(() => undefined))?.ok) break;
    assert.equal(child.exitCode, null, `servidor encerrou prematuramente: ${stderrLog}`);
    await delay(25);
  }

  // 1. /health e /robots.txt sem credenciais + X-Robots-Tag
  const healthRes = await fetch(`${base}/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-robots-tag'), 'noindex');
  const healthJson = await healthRes.json();
  assert.equal(healthJson.version, MCP_SERVER_VERSION);
  assert.equal(healthJson.mode, 'run-pilot-shared');

  const robotsRes = await fetch(`${base}/robots.txt`);
  assert.equal(robotsRes.status, 200);
  assert.equal(robotsRes.headers.get('x-robots-tag'), 'noindex');
  assert.match(await robotsRes.text(), /Disallow: \/logs\/\nAllow: \/logs\/login\nDisallow: \/mcp/);

  // 2. Login do operador -> cookie -> abertura de /logs/kpis
  const loginRes = await fetch(`${base}/logs/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
    redirect: 'manual',
  });
  assert.equal(loginRes.status, 303);
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert.match(cookie, /^mcp_monitor_session=/);

  const kpisAuthRes = await fetch(`${base}/logs/kpis`, { headers: { cookie } });
  assert.equal(kpisAuthRes.status, 200);
  assert.equal(kpisAuthRes.headers.get('x-robots-tag'), 'noindex');
  const kpisAuth = await kpisAuthRes.json();
  assert.equal(kpisAuth.currentVersion, '1.5.18');
  assert.equal(kpisAuth.windowKey, 'v1.5.18');
  assert.equal(kpisAuth.compareKey, 'v1.5.17');
  assert.equal(kpisAuth.current.reliability.totalCalls, 0);
  assert.equal(kpisAuth.baseline.reliability.totalCalls, 2);

  // 3. Remove o cookie e pede atualizacao de /logs/kpis -> espera 401 registrado no stderr e no historico sem disparar KPIs
  const kpisNoCookie = await fetch(`${base}/logs/kpis`);
  assert.equal(kpisNoCookie.status, 401);
  assert.equal(kpisNoCookie.headers.get('x-robots-tag'), 'noindex');
  assert.match(stderrLog, /\[auth\] 401 GET \/kpis \| header AUSENTE/);

  const expiredPage = await fetch(`${base}/logs/login?expired=1`);
  assert.equal(expiredPage.status, 200);
  assert.match(await expiredPage.text(), /Sua sessão expirou/);

  const snapRes = await fetch(`${base}/logs/api`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json();
  assert.ok(
    snap.transactions.some((tx) => tx.category === 'auth' && tx.event === 'auth.failed' && /401 GET \/kpis/.test(tx.error ?? '')),
    'evento auth.failed de /logs/kpis deve aparecer no historico',
  );
  assert.equal(snap.kpis.current.reliability.totalCalls, 0, 'evento de autenticacao nao deve disparar KPIs');
  assert.equal(snap.stats.totalToolCalls, 0, 'evento de autenticacao nao deve somar em totalToolCalls');
});
