# Renovação da sessão do painel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Manter a sessão do painel `/logs` válida por 24 horas e renová-la enquanto uma aba autenticada permanecer aberta, sem poluir as estatísticas operacionais.

**Architecture:** O registro de sessão em memória continuará sendo a fonte de validade. O middleware renovará o TTL e reemitirá o cookie nas respostas autenticadas. Uma rota leve de heartbeat será chamada pelo JavaScript do painel a cada 12 horas e terá o mesmo tratamento de expiração usado pelo KPI.

**Tech Stack:** TypeScript, Express, HTML/JavaScript embutido em `src/monitor.ts`, Node test runner.

**Spec:** `docs/superpowers/specs/2026-11-27-monitor-session-renewal-design.md`

## Global Constraints

- TTL do painel: 24 horas.
- Intervalo do heartbeat: 12 horas.
- Logout remove a sessão imediatamente.
- OAuth e sessões MCP de `/mcp` permanecem inalterados.
- A rota de heartbeat não cria transações, chamadas de ferramenta, eventos de autenticação ou contagens KPI.

## Review Focus

- Cookie renovado em requisição autenticada, incluindo `Max-Age=86400`. Teste de integração cobre o cabeçalho e o acesso seguinte.
- Cookie ausente ou expirado no heartbeat retorna 401 sem renovar sessão. Teste de integração cobre ambos os casos.
- Falha 401 no heartbeat fecha SSE e redireciona ao login. Teste de HTML verifica o código de heartbeat e o caminho de expiração.
- Heartbeat não altera contadores ou transações do snapshot. Teste de integração compara estatísticas antes e depois.
- Logout continua invalidando o cookie renovado. Teste de integração reutiliza o cookie após logout.

### Task 1: Fixar o comportamento da sessão no teste de integração

**Files:**
- Modify: `test/server.test.mjs`

**Interfaces:**
- Consumes the existing `/logs/login`, `/logs`, `/logs/api`, `/logs/stream` endpoints.
- Produces regression assertions for the new `/logs/heartbeat` endpoint and 24-hour cookie renewal.

- [ ] **Step 1: Write the failing tests**

  Extend the authenticated panel flow to assert that login and an authenticated panel request emit `Max-Age=86400`, that `GET /logs/heartbeat` returns JSON success and another 24-hour cookie, that the heartbeat response does not change `stats.totalToolCalls` or transaction count, and that no-cookie heartbeat returns 401.

- [ ] **Step 2: Run the focused integration test to verify it fails**

  Run: `npm run build && node --test test/server.test.mjs`
  Expected: FAIL because `/logs/heartbeat` is not implemented and the current cookie has `Max-Age=900`.

### Task 2: Implement server-side 24-hour rolling sessions

**Files:**
- Modify: `src/server.ts`
- Modify: `src/monitor.ts`

**Interfaces:**
- `checkMonitorAuth(req, res)` continues returning `AuthContext | null` and renews valid cookie sessions.
- `monitorRouter` exposes authenticated `GET /logs/heartbeat` returning `{ status: "ok" }`.
- `renderLogsDashboardHtml()` includes the browser heartbeat loop.

- [ ] **Step 1: Implement the minimal server change**

  Set the monitor TTL to `24 * 60 * 60 * 1000`, centralize cookie emission so valid cookie requests reissue `Set-Cookie`, and add the authenticated heartbeat route without touching MCP or OAuth paths.

- [ ] **Step 2: Add the dashboard heartbeat behavior**

  Add a 12-hour timer that calls `/logs/heartbeat` with same-origin credentials. On 401, set the existing expiration guard, close the SSE stream, and redirect to `/logs/login?expired=1`. Ignore transient network failures so the next timer can retry.

- [ ] **Step 3: Run the focused test to verify it passes**

  Run: `npm run build && node --test test/server.test.mjs`
  Expected: PASS with the new cookie and heartbeat assertions.

### Task 3: Review statistics and complete repository verification

**Files:**
- Modify: `docs/superpowers/specs/2026-11-27-monitor-session-renewal-design.md` only if the implementation review finds a necessary clarification.

**Interfaces:**
- Uses `McpMonitor.getSnapshot()` and `getKpiReport()` as the existing statistics sources.

- [ ] **Step 1: Inspect the KPI paths for heartbeat side effects**

  Confirm the heartbeat route does not call `startToolCall`, `finishToolCall`, `recordAuth`, or mutate KPI counters. Record any concrete improvement needed in the implementation.

- [ ] **Step 2: Run the complete verification suite**

  Run: `npm run typecheck`, `npm run lint`, `npm test`, and `git diff --check`.
  Expected: all commands exit 0 with no lint or whitespace errors.

- [ ] **Step 3: Review the final diff and report statistics findings**

  Check the changed files, the cookie/heartbeat behavior, and whether the existing KPI denominators remain unchanged. Report any remaining measurement limitation separately from the implementation result.
