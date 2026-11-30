# Identificação de Contextos e Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Exigir um identificador por chat MCP, propagar o contexto para auditoria e exibir seu estado agregado no dashboard.

**Architecture:** O servidor extrai o ID do `_meta` do `initialize` ou do cabeçalho de fallback, valida e associa o valor à sessão MCP. O monitor armazena o contexto em sessões e transações e calcula snapshots agregados. O dashboard recebe os snapshots por SSE e permite filtrar sessões e transações por contexto.

**Tech Stack:** TypeScript, Express, MCP TypeScript SDK, HTML/JavaScript embutido, Node test runner.

**Spec:** `docs/superpowers/specs/2026-11-27-context-observability-design.md`

## Global Constraints

- Chave `_meta`: `com.criaelo/mcp-context-id`.
- Fallback HTTP: `X-MCP-Context-ID`.
- ID obrigatório no `initialize`.
- O ID é correlação, nunca autorização.
- Histórico sem ID aparece como `sem_contexto`.
- KPIs existentes mantêm seus denominadores.
- Incrementar patch para `1.5.5` em `package.json` e `package-lock.json`.

## Review Focus

- `initialize` sem ID ou com ID inválido retorna 400 sem criar transporte.
- Chamadas subsequentes herdam o contexto da sessão e rejeitam ID conflitante.
- Histórico legado sem `context_id` continua hidratando como `sem_contexto`.
- Contextos com múltiplas sessões agregam atividade e chamadas corretamente.
- Dashboard atualiza contexto, sessão e transação sem duplicar registros via SSE.

### Task 1: Fixar contrato de contexto no handshake e auditoria

**Files:**
- Modify: `test/server.test.mjs`
- Modify: `src/server.ts`
- Modify: `src/audit.ts`
- Modify: `src/monitor.ts`
- Modify: `package.json`
- Modify: `package-lock.json`

- [x] Escrever testes falhos para initialize sem ID, initialize com `_meta`, fallback por cabeçalho, propagação a `tools/list`/`tools/call` e rejeição de conflito.
- [x] Executar `npm run build && node --test test/server.test.mjs` e observar as falhas.
- [x] Implementar validação, associação de contexto, propagação para registros/auditoria e atualizar a versão para 1.5.5.
- [x] Executar o teste focado e confirmar aprovação.

### Task 2: Agrupar contextos no monitor

**Files:**
- Modify: `src/monitor.ts`
- Modify: `test/server.test.mjs`

- [x] Escrever teste para snapshot com `contexts`, status agregado e contexto `sem_contexto`.
- [x] Executar o teste para observar a ausência do agrupamento.
- [x] Implementar `ContextSnapshot`, cálculo por sessões/transações e eventos SSE de contexto.
- [x] Executar testes do servidor e confirmar o agrupamento.

### Task 3: Alterar o dashboard

**Files:**
- Modify: `src/monitor.ts`
- Modify: `test/server.test.mjs`

- [x] Escrever asserções HTML para a aba Contextos, colunas de contexto e filtro.
- [x] Executar o teste para observar os elementos ausentes.
- [x] Implementar renderização, filtros, estados e atualização SSE sem alterar KPIs.
- [x] Executar testes focados e confirmar aprovação.

### Task 4: Verificação final

- [x] Executar `npm run typecheck`, `npm run lint`, `npm test` e `git diff --check`.
- [x] Confirmar `/health`, handshake com contexto, `tools/list`, `/logs/kpis` e contexto no audit.
- [x] Revisar o diff e registrar qualquer limitação de compatibilidade.
