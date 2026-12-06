#!/usr/bin/env node
import express, { type NextFunction, type Request, type Response } from "express";
import { randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { tools } from "./tools.js";
import { DevAgentOAuthProvider } from "./oauth.js";
import { MCP_SERVER_VERSION, auditLogPath, auditToolCall } from "./audit.js";
import { compactAuditFiles, configuredExpiredVersions } from "./audit-retention.js";
import { McpMonitor, renderMonitorLoginHtml } from "./monitor.js";
import { ContextArchiveStore, isNamedContextId } from "./context-archive.js";

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;
// URL publica (issuer OAuth e resource do MCP). Em producao: https://mcp.criaelo.com
const PUBLIC_URL = process.env.PUBLIC_URL ?? `http://localhost:${PORT}`;
const SESSION_IDLE_TTL_MS = Number(process.env.MCP_SESSION_IDLE_TTL_MS ?? 2 * 60 * 1000);
const MAX_IDLE_SESSIONS = Number(process.env.MCP_MAX_IDLE_SESSIONS ?? 100);
const LOG_PROTOCOL_EVENTS = process.env.MCP_LOG_PROTOCOL_EVENTS?.toLowerCase() === "true";
const REQUIRE_CONTEXT_ID = process.env.MCP_REQUIRE_CONTEXT_ID?.toLowerCase() === "true";
const pilotDirectory = process.env.MCP_RUN_PILOT_DATA_DIR?.trim();
const sharedPilot = process.env.MCP_RUN_PILOT_SHARED?.toLowerCase() === "true";
const pilotOnly = Boolean(pilotDirectory) && !sharedPilot;
const executorBridge = process.env.MCP_EXECUTOR_BRIDGE === "true";
if (sharedPilot && !pilotDirectory) throw new Error("RUN_PILOT_SHARED_REQUIRES_DATA_DIR");
if (executorBridge && !pilotDirectory) throw new Error("EXECUTOR_BRIDGE_REQUIRES_RUN_PILOT_DATA_DIR");

if (!AUTH_TOKEN) {
  console.error(
    "ERRO: defina a variavel de ambiente MCP_AUTH_TOKEN com um token secreto antes de iniciar.\n" +
      "Ex: MCP_AUTH_TOKEN=$(openssl rand -hex 32) npm start",
  );
  process.exit(1);
}

// Senha exigida na tela de aprovacao OAuth (fallback: o proprio MCP_AUTH_TOKEN).
const APPROVAL_PASSWORD = process.env.OAUTH_APPROVAL_PASSWORD ?? AUTH_TOKEN;
const legacyDataDir = process.env.MCP_DATA_DIR
  ? path.resolve(process.env.MCP_DATA_DIR)
  : path.resolve(process.cwd(), "data");
const pilotModule = pilotDirectory ? await import("./run-pilot.js") : undefined;
if (pilotDirectory && (!path.isAbsolute(pilotDirectory) || path.normalize(pilotDirectory) === legacyDataDir ||
    !["127.0.0.1", "::1"].includes(HOST) || !process.env.OAUTH_APPROVAL_PASSWORD || APPROVAL_PASSWORD === AUTH_TOKEN)) {
  throw new Error("RUN_PILOT_REQUIRES_SEPARATE_DATA_LOOPBACK_AND_APPROVAL_PASSWORD");
}
const runData = pilotDirectory && pilotModule ? pilotModule.privateRunDirectory(pilotDirectory) : undefined;
const DATA_DIR = pilotOnly && runData ? runData : legacyDataDir;
const pilot = runData && pilotModule ? pilotModule.openRunStore(path.join(runData, "runs.sqlite"), Date.now, { executorBridge }) : undefined;
if (pilotOnly) process.env.MCP_AUDIT_LOG_PATH = path.join(DATA_DIR, "audit.jsonl");
const generalInFlight = new Map<string, number>();
function isReservedWriter(clientId: string | undefined, type: AuthContext["type"] | undefined): boolean {
  return Boolean(sharedPilot && pilot && clientId && type === "oauth" && pilot.writerIsReserved(clientId));
}

const monitor = new McpMonitor();
const auditPath = auditLogPath();
if (auditPath && configuredExpiredVersions.size > 0) {
  const retention = await compactAuditFiles(auditPath, configuredExpiredVersions, true);
  console.info("[audit-retention]", JSON.stringify(retention));
}
await monitor.hydrateFromAuditFile(auditPath);

const oauthProvider = new DevAgentOAuthProvider(DATA_DIR, APPROVAL_PASSWORD, monitor);
const mcpUrl = new URL("/mcp", PUBLIC_URL);
const contextArchives = new ContextArchiveStore(DATA_DIR);
const contextArchivesRoute = /^\/logs\/context-archives\/?$/i;

interface AuditRequestContext {
  remoteIp?: string;
  clientId?: string;
  authType?: AuthContext["type"];
  contextId?: string;
}

const toolDescriptors = tools.map((tool) => ({
  tool,
  config: {
    title: tool.title,
    description: tool.description,
    inputSchema: tool.schema,
    annotations: tool.annotations,
  },
}));

const diagnosticToolGuidance = new Map([
  ["git_overview", "verificar branch e commit do alvo antes de avaliar a implementação"],
  ["search_code", "localizar evidências de implementação e testes no repositório"],
  ["read_file", "conferir um arquivo conhecido ou um trecho com números de linha"],
  ["read_files", "conferir vários arquivos ou várias faixas relacionadas em uma chamada"],
]);
// The operation requires an ID; SDK-level optionality lets the handler return actionable recovery.
const contextIdArgument = z.string().optional().describe(
  "Obrigatório em cada chamada: ID opaco e sem segredos, fornecido ou confirmado pelo usuário. Reutilize o mesmo ID durante a tarefa.",
);
const toolContextNotice = " context_id é obrigatório em cada chamada, mesmo com sessão vinculada. Use o mesmo ID opaco fornecido ou confirmado pelo usuário. Sem ID, retorna CONTEXT_REQUIRED sem executar. Se não souber o ID, pergunte «Qual é o context_id desta tarefa?» e aguarde antes de retomar a mesma operação.";
const reservationGuidance = "Pare e peça ao Xico uma reserva válida para o piloto.";
const directDiagnosticGuidance =
  "Para consulta direta, confirme com o usuário o objetivo, o repositório, o alvo e a ref quando aplicável. " +
  "Use um context_id fornecido ou confirmado pelo usuário, opaco e sem segredos. Se o escopo e o context_id já estiverem confirmados, reutilize-os sem perguntar. " +
  "Sem reserva ativa para o cliente OAuth, use git_overview, search_code, read_file e read_files conforme a tarefa e passe o mesmo context_id em cada chamada.";
const toolContextRecovery = {
  CONTEXT_REQUIRED: {
    action: "ASK_USER_FOR_CONTEXT",
    guidance: "A ferramenta não foi executada. Se ainda não houver um ID confirmado, neste turno, pergunte ao usuário: «Qual é o context_id desta tarefa?» Peça um ID sem segredos e aguarde a resposta, sem repetir a chamada e sem trocar de ferramenta. Depois, retome a mesma chamada com o context_id fornecido e reutilize esse ID nas próximas chamadas da tarefa. Se o ID já foi confirmado nesta conversa, use-o sem perguntar de novo. Não invente um ID.",
  },
  CONTEXT_INVALID: {
    action: "CORRECT_TOOL_CONTEXT",
    guidance: "Confirme com o usuário um context_id válido e corrija o argumento da ferramenta. Use um ID opaco, sem segredos, de 1 a 128 caracteres: comece com letra ASCII ou dígito e use apenas letras ASCII, dígitos ou ._~-. Não use sem_contexto.",
  },
  CONTEXT_MISMATCH: {
    action: "MATCH_OR_REOPEN_CONTEXT",
    guidance: "Informe explicitamente o context_id confirmado que corresponde à sessão. Para trabalhar em outro contexto, confirme-o com o usuário e abra uma nova sessão MCP; não omita o argumento nem reatribua a sessão existente.",
  },
};

type ToolContextError = keyof typeof toolContextRecovery;

function resolveToolContext(bound: string | undefined, raw: unknown): { contextId?: string; error?: ToolContextError } {
  if (raw === undefined) return { error: "CONTEXT_REQUIRED" };
  const requested = normalizeContextId(raw);
  if (!requested) return { error: "CONTEXT_INVALID" };
  if (bound && requested !== bound) return { error: "CONTEXT_MISMATCH" };
  return { contextId: requested };
}

function refuseToolContext(code: ToolContextError) {
  const { action, guidance } = toolContextRecovery[code];
  // Some connectors expose only the first text item. Put the recovery action there.
  const content = code === "CONTEXT_REQUIRED"
    ? [{ type: "text" as const, text: `${code}: ${guidance}` }]
    : [{ type: "text" as const, text: code }, { type: "text" as const, text: guidance }];
  return {
    content,
    isError: true,
    structuredContent: { code, action },
  };
}

/** Cria uma instancia do servidor MCP com todas as ferramentas registradas. */
function buildServer(context: AuditRequestContext = {}): McpServer {
  const hasRunTools = Boolean(pilot && (pilotOnly || context.authType === "oauth"));
  const directDiagnostics = sharedPilot && hasRunTools;

  const startInstructions = "start_run não cria reserva nem inicia consulta direta. Use somente o run_id fornecido pelo Xico para uma reserva válida. ";
  const runInstructions = startInstructions + (executorBridge
    ? "No catálogo, use start_run, consulte list_plan_modules e finalize com finish_run. No executor, use start_run, record_progress e finalize com finish_run com report_kind executor."
    : "Use start_run, depois list_plan_modules e por último finish_run.");
  const server = new McpServer(
    { name: "mcp-dev-agent", version: MCP_SERVER_VERSION },
    {
      instructions: "Todas as ferramentas exigem context_id explícito em arguments, inclusive as do piloto. " +
        "Ele não substitui autenticação nem run_id. A conexão e a descoberta do catálogo não executam ferramentas." +
        toolContextNotice + " Não invente um ID nem troque de ferramenta para contornar a recusa.\n" +
        (pilotOnly ? runInstructions + " Não execute comandos nem altere arquivos." :
        (directDiagnostics ? runInstructions +
          " O servidor restringe as ferramentas gerais enquanto houver reserva para o cliente OAuth. " +
          directDiagnosticGuidance + "\n" : "") +
        `Servidor de desenvolvimento na VM (${tools.length} ferramentas gerais). Use as ferramentas conforme a tarefa:\n` +
        "1. LOCALIZACAO E EXISTENCIA DE CAMINHOS: Para checar se 1 ou mais arquivos/diretorios existem (sem erro ENOENT), use stat_path (ou read_file com allow_missing=true). Use find_files para localizar arquivos ou worktrees por nome, substring ou glob, aceitando alternancia com '|' (ex.: pattern='sidebar', pattern='*inbox*|*media*|*.spec.ts', max_depth=1..10; tambem lista diretorios de topo correspondentes e busca automaticamente em .sdd/.superpowers) e list_directory (com pattern opcional para filtrar por nome/glob e max_depth de 1 a 4) para explorar a estrutura de pastas. Nunca use find/ls/test via run_command.\n" +
        "2. BUSCA EM CODIGO: Use SEMPRE search_code (ripgrep nativo) para buscar texto/regex dentro de arquivos. Passe o path mais especifico possivel (ex.: '/root/repos/app/src') e use fixed_strings=true ao buscar trechos literais com (), {}, [] ou $.\n" +
        "3. LEITURA DE ARQUIVOS: Para 1 arquivo use read_file (use allow_missing=true se o arquivo puder nao existir); para varios arquivos ou faixas use read_files. Passe offset/limit quando conhecer as linhas. Se uma secao tiver previa parcial, use read_command_output com o artifact_id do lote e o offset/limit da secao. Use as secoes validas e recupere apenas o item com falha. O sucesso da chamada nao garante o sucesso de cada item.\n" +
        "4. EDICAO DE ARQUIVOS: Agrupe trechos independentes conhecidos do mesmo arquivo com multi_edit_file e use contexto unico. Se o lote falhar, nenhuma alteracao foi gravada. Corrija os blocos com falha usando as dicas retornadas se forem suficientes. Caso contrario, releia apenas as linhas afetadas. Reenvie o lote completo corrigido, incluindo os blocos validados. Use edit_file para um trecho ou quando a proxima mudanca depender do resultado. Para criar/sobrescrever o arquivo inteiro use write_file.\n" +
        "5. COMANDOS CURTOS VS LONGOS: Para raiz, branch, HEAD e estado dos arquivos use git_overview (diff_summary para estatisticas). Use run_command para operacoes rapidas como git diff detalhado ou gh pr view. Para builds, suites de teste, deploys, instalacoes, gh run watch (use 'gh run watch <id> --interval 15'), pipelines encadeados (lint && build && test) ou invocacao de subagentes CLI (agy), use start_command. Consulte o status com poll_command so enquanto o ultimo status for running. Passe o job_id retornado, offset=next_offset e stderr_offset=next_stderr_offset quando presente, usando os cursores da resposta anterior. No poll_command, use wait_ms=60000..180000 (120000..180000 para agy, vitest, playwright, gh run watch e builds longos). Um status terminal de start_command ou poll_command encerra as consultas de status. Voce ainda pode recuperar a saida depois, se necessario.\n" +
        "6. SAIDAS GRANDES E IMAGENS: Saidas >30k chars geram artifact_id (retido por 24h) para leitura paginada via read_command_output. Para screenshots/imagens (PNG/JPEG/GIF/WebP), use read_image (ImageContent MCP nativo)."),
    },
  );

  if (hasRunTools && pilot && pilotModule) {
    pilotModule.registerRunTools(server, pilot, context.clientId, async (tool, runId, extra, handle, rawContextId) => {
      // Não duplicar nomes de módulos, recibos nem texto do ChatGPT no log.
      const waitingForGeneralCalls = Boolean(context.clientId && (generalInFlight.get(context.clientId) ?? 0) > 0);
      const resolved = resolveToolContext(context.contextId, rawContextId);
      const meta = { tool, args: resolved.error || waitingForGeneralCalls ? {} : { run_id: runId },
        clientId: context.clientId, contextId: resolved.contextId,
        sessionId: extra.sessionId, requestId: extra.requestId, remoteIp: context.remoteIp, startedAtMs: Date.now() };
      const txId = monitor.startToolCall({ ...meta, admitted: !waitingForGeneralCalls && !resolved.error });
      if (resolved.error) {
        monitor.finishToolCall(txId, { error: resolved.error });
        await auditToolCall({ ...meta, error: resolved.error });
        return refuseToolContext(resolved.error);
      }
      try {
        if (waitingForGeneralCalls) throw new pilotModule.RunPilotError("RUN_WAITING_FOR_GENERAL_CALLS");
        const content = handle();
        const auditResult = { content: [{ type: "text" as const, text: "Operação registrada no piloto." }] };
        monitor.finishToolCall(txId, { result: auditResult });
        await auditToolCall({ ...meta, result: auditResult });
        return { content: [{ type: "text" as const, text: JSON.stringify(content) }] };
      } catch (e) {
        const error = e instanceof pilotModule.RunPilotError ? e.message : "RUN_PILOT_INTERNAL_ERROR";
        monitor.finishToolCall(txId, { error });
        await auditToolCall({ ...meta, error });
        if (error === "RUN_NOT_AVAILABLE") {
          const content = [
            { type: "text" as const, text: error },
            { type: "text" as const, text: directDiagnostics
              ? "Não invente nem reenvie o run_id. Se a tarefa for um piloto coordenado, pare e peça ao Xico uma reserva válida. " + directDiagnosticGuidance
              : reservationGuidance },
          ];
          return {
            content,
            isError: true,
            ...(directDiagnostics ? { structuredContent: { code: error, action: "CONFIRM_CONTEXT_OR_REQUEST_RESERVATION" } } : {}),
          };
        }
        return { content: [{ type: "text" as const, text: error }], isError: true };
      }
    }, { executorBridge, contextIdArgument, contextNotice: toolContextNotice });
    if (pilotOnly) return server;
  }

  for (const { tool, config } of toolDescriptors) {
    const guidance = directDiagnostics ? diagnosticToolGuidance.get(tool.name) : undefined;

    server.registerTool(
      tool.name,
      {
        ...config,
        description: config.description + (guidance ? ` Para consulta direta, use esta ferramenta para ${guidance}.` : "") + toolContextNotice,
        inputSchema: { ...config.inputSchema, context_id: contextIdArgument },
      },
      async (args: Record<string, unknown>, extra) => {
        const startedAtMs = Date.now();
        const resolvedClientId = context.clientId ?? extra.authInfo?.clientId;
        const { context_id: rawContextId, ...handlerArgs } = args;
        const resolved = resolveToolContext(context.contextId, rawContextId);
        const error = resolved.error ?? (isReservedWriter(resolvedClientId, context.authType) ? "RUN_ACTIVE_ONLY_PILOT_TOOLS_ALLOWED" : undefined);
        const auditBase = {
          tool: tool.name,
          args: error ? {} : handlerArgs,
          sessionId: extra.sessionId,
          requestId: extra.requestId,
          clientId: resolvedClientId,
          contextId: resolved.contextId,
          remoteIp: context.remoteIp,
          startedAtMs,
        };
        const txId = monitor.startToolCall({ ...auditBase, admitted: !error });
        const trackedClient = sharedPilot && context.authType === "oauth" ? resolvedClientId : undefined;
        let admitted = false;
        try {
          if (error) {
            monitor.finishToolCall(txId, { error });
            // Negar sem guardar argumentos fornecidos pelo cliente.
            await auditToolCall({ ...auditBase, error });
            if (resolved.error) return refuseToolContext(resolved.error);
            return { content: [{ type: "text" as const, text: error }], isError: true };
          }
          if (trackedClient) {
            generalInFlight.set(trackedClient, (generalInFlight.get(trackedClient) ?? 0) + 1);
            admitted = true;
          }
          const result = await tool.handler(handlerArgs);
          monitor.finishToolCall(txId, { result });
          await auditToolCall({ ...auditBase, result });
          return result;
        } catch (err) {
          monitor.finishToolCall(txId, { error: err });
          await auditToolCall({ ...auditBase, error: err });
          const details = err instanceof Error ? err.stack ?? err.message : String(err);
          return { content: [{ type: "text" as const, text: `ERRO: ${details}` }], isError: true };
        } finally {
          if (trackedClient && admitted) {
            const remaining = (generalInFlight.get(trackedClient) ?? 1) - 1;
            if (remaining > 0) generalInFlight.set(trackedClient, remaining);
            else generalInFlight.delete(trackedClient);
          }
        }
      },
    );
  }

  return server;
}

const app = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Robots-Tag", "noindex");
  next();
});

app.get("/robots.txt", (_req, res) => {
  // O login publico precisa ser rastreavel para o buscador ler o noindex.
  res.type("text/plain").send("User-agent: *\nDisallow: /logs/\nAllow: /logs/login\nDisallow: /mcp\n");
});

// Por padrao, confia apenas em proxies locais (ex.: cloudflared em 127.0.0.1).
// Isso permite que req.ip reflita X-Forwarded-For sem aceitar spoofing de clientes remotos diretos.
const trustProxyRaw = (process.env.MCP_TRUST_PROXY ?? "loopback").trim();
if (trustProxyRaw.toLowerCase() === "false") app.set("trust proxy", false);
else if (trustProxyRaw.toLowerCase() === "true") app.set("trust proxy", true);
else if (/^\d+$/.test(trustProxyRaw)) app.set("trust proxy", Number(trustProxyRaw));
else app.set("trust proxy", trustProxyRaw);

// Parser JSON enxuto para rotas publicas/OAuth; o parser do /mcp roda somente apos checkAuth.
const smallJsonParser = express.json({ limit: "256kb" });
const MCP_REQUEST_BODY_LIMIT = pilotOnly ? "32kb" : process.env.MCP_REQUEST_BODY_LIMIT?.trim() || "16mb";
const mcpJsonParser = express.json({ limit: MCP_REQUEST_BODY_LIMIT });
app.use((req, res, next) => {
  if (req.path === "/mcp" || (req.method === "POST" && contextArchivesRoute.test(req.path))) return next();
  return smallJsonParser(req, res, next);
});

// Endpoints OAuth (para o ChatGPT e outros clientes MCP que exigem OAuth):
// /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource/mcp,
// /authorize, /token, /register (DCR) e /revoke — mais a tela de aprovacao.
app.use(
  mcpAuthRouter({
    provider: oauthProvider,
    issuerUrl: new URL(PUBLIC_URL),
    resourceServerUrl: mcpUrl,
    resourceName: "mcp-dev-agent",
  }),
);
app.use(oauthProvider.approvalRouter());

/**
 * Normaliza o header Authorization e extrai o token.
 * Tolera: token cru, "Bearer <t>", esquema em qualquer caixa e prefixo "Bearer"
 * duplicado (comum quando o conector do Copilot Studio ja adiciona o esquema).
 */
function extractToken(header: string): string {
  let value = header.trim();
  // Remove prefixos "bearer " repetidos (case-insensitive), ex: "Bearer Bearer <t>".
  while (/^bearer\s+/i.test(value)) {
    value = value.replace(/^bearer\s+/i, "");
  }
  return value.trim();
}

/** Mascara o token para logs: mostra so os 4 primeiros e ultimos caracteres. */
function mask(t: string): string {
  if (t.length <= 8) return "****";
  return `${t.slice(0, 4)}...${t.slice(-4)} (len ${t.length})`;
}

function matchesStaticToken(candidate: string): boolean {
  if (!AUTH_TOKEN) return false;
  const candidateBytes = Buffer.from(candidate);
  const expectedBytes = Buffer.from(AUTH_TOKEN);
  return candidateBytes.length === expectedBytes.length && timingSafeEqual(candidateBytes, expectedBytes);
}

/**
 * Autenticacao em todas as rotas MCP. Aceita duas credenciais:
 * - o token estatico MCP_AUTH_TOKEN (Copilot Studio);
 * - um access token OAuth emitido por este servidor (ChatGPT).
 */
interface AuthContext {
  type: "static" | "oauth";
  clientId: string;
}

async function checkAuth(req: Request, res: Response): Promise<AuthContext | null> {
  const rawHeader = (req.headers.authorization as string | undefined) ?? "";
  const token = extractToken(rawHeader);

  if (!pilotOnly && matchesStaticToken(token)) return { type: "static", clientId: "static-token" };
  if (token) {
    try {
      const info = await oauthProvider.verifyAccessToken(token);
      return { type: "oauth", clientId: info.clientId };
    } catch {
      // Nao e um access token OAuth valido; cai no 401 abaixo.
    }
  }

  console.warn(
    `[auth] 401 ${req.method} ${req.path} | header ${rawHeader ? "presente" : "AUSENTE"}` +
      (pilot ? "" : ` | token recebido: ${token ? mask(token) : "(nenhum)"}`),
  );
  monitor.recordEvent({
    category: "auth",
    event: "auth.failed",
    status: "error",
    remoteIp: req.ip,
    error: `401 ${req.method} ${req.path} (${rawHeader ? (pilot ? "credencial rejeitada" : `token ${mask(token)}`) : "sem header Authorization"})`,
  });
  // WWW-Authenticate aponta o resource metadata para clientes OAuth (spec MCP).
  res.setHeader(
    "WWW-Authenticate",
    `Bearer error="invalid_token", error_description="Token invalido ou ausente", ` +
      `resource_metadata="${getOAuthProtectedResourceMetadataUrl(mcpUrl)}"`,
  );
  res.status(401).json({
    jsonrpc: "2.0",
    error: { code: -32001, message: "Nao autorizado: Bearer token invalido ou ausente." },
    id: null,
  });
  return null;
}

interface MonitorCookieSession {
  auth: AuthContext;
  expiresAt: number;
}

const monitorCookieSessions = new Map<string, MonitorCookieSession>();
const MONITOR_COOKIE_TTL_MS = 24 * 60 * 60 * 1000;
const MONITOR_COOKIE_NAME = "mcp_monitor_session";
const MONITOR_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const parsedMonitorLoginMaxAttempts = Number(process.env.MCP_MONITOR_LOGIN_MAX_ATTEMPTS ?? 10);
const MONITOR_LOGIN_MAX_ATTEMPTS = Number.isInteger(parsedMonitorLoginMaxAttempts) && parsedMonitorLoginMaxAttempts > 0
  ? parsedMonitorLoginMaxAttempts
  : 10;
const monitorLoginAttempts = new Map<string, { count: number; resetAt: number }>();

function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function setMonitorCookie(req: Request, res: Response, sessionId: string): void {
  while (monitorCookieSessions.size > 100) {
    const oldest = monitorCookieSessions.keys().next().value;
    if (oldest === undefined) break;
    monitorCookieSessions.delete(oldest);
  }
  const secure = req.protocol === "https" ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${MONITOR_COOKIE_NAME}=${encodeURIComponent(sessionId)}; Path=/logs; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(MONITOR_COOKIE_TTL_MS / 1000)}${secure}`,
  );
}

function issueMonitorCookie(req: Request, res: Response, auth: AuthContext): void {
  const sessionId = randomUUID();
  monitorCookieSessions.set(sessionId, { auth, expiresAt: Date.now() + MONITOR_COOKIE_TTL_MS });
  setMonitorCookie(req, res, sessionId);
}

function clearMonitorCookie(req: Request, res: Response): void {
  const secure = req.protocol === "https" ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${MONITOR_COOKIE_NAME}=; Path=/logs; HttpOnly; SameSite=Strict; Max-Age=0${secure}`,
  );
}

async function checkMonitorAuth(req: Request, res: Response): Promise<AuthContext | null> {
  const rawHeader = (req.headers.authorization as string | undefined) ?? "";
  if (sharedPilot && rawHeader.trim() && matchesStaticToken(extractToken(rawHeader))) {
    const operator: AuthContext = { type: "static", clientId: "static-token" };
    issueMonitorCookie(req, res, operator);
    return operator;
  }
  if (!pilot && rawHeader.trim()) {
    const auth = await checkAuth(req, res);
    if (auth) issueMonitorCookie(req, res, auth);
    return auth;
  }

  const cookieId = parseCookieHeader(req.headers.cookie, MONITOR_COOKIE_NAME);
  const cookieSession = cookieId ? monitorCookieSessions.get(cookieId) : undefined;
  if (cookieSession && cookieSession.expiresAt > Date.now() && (!pilot || cookieSession.auth.type === "static")) {
    cookieSession.expiresAt = Date.now() + MONITOR_COOKIE_TTL_MS;
    setMonitorCookie(req, res, cookieId!);
    return cookieSession.auth;
  }
  if (cookieId) monitorCookieSessions.delete(cookieId);

  if (pilot) {
    res.status(401).json({ error: "Painel do piloto requer login separado do OAuth do conector." });
    return null;
  }
  return checkAuth(req, res);
}

async function requireMonitorAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const acceptsHtml = req.headers.accept?.includes("text/html") && !req.headers.accept?.includes("application/json");
  const hasAuthorization = Boolean((req.headers.authorization as string | undefined)?.trim());
  if (acceptsHtml && !hasAuthorization) {
    const cookieId = parseCookieHeader(req.headers.cookie, MONITOR_COOKIE_NAME);
    const cookieSession = cookieId ? monitorCookieSessions.get(cookieId) : undefined;
    if (!cookieSession || cookieSession.expiresAt <= Date.now()) {
      if (cookieId) {
        monitorCookieSessions.delete(cookieId);
        clearMonitorCookie(req, res);
      }
      res.redirect(302, "/logs/login");
      return;
    }
  }
  const auth = await checkMonitorAuth(req, res);
  if (auth) {
    res.locals.monitorAuth = auth;
    next();
  }
}

const monitorFormParser = express.urlencoded({ extended: false, limit: "8kb" });
app.get("/logs/login", (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const message = req.query.expired === "1" ? "Sua sessão expirou. Entre novamente para acessar o painel." : undefined;
  res.status(200).type("html").send(renderMonitorLoginHtml(message));
});

app.post("/logs/login", monitorFormParser, (req: Request, res: Response) => {
  const ip = req.ip ?? "?";
  const now = Date.now();
  if (monitorLoginAttempts.size > 1_000) {
    for (const [knownIp, knownAttempts] of monitorLoginAttempts) {
      if (knownAttempts.resetAt <= now) monitorLoginAttempts.delete(knownIp);
    }
  }
  const attempts = monitorLoginAttempts.get(ip);
  if (attempts && attempts.resetAt <= now) monitorLoginAttempts.delete(ip);
  const currentAttempts = monitorLoginAttempts.get(ip);
  if (currentAttempts && currentAttempts.count >= MONITOR_LOGIN_MAX_ATTEMPTS) {
    res.setHeader("Retry-After", String(Math.ceil((currentAttempts.resetAt - now) / 1000)));
    res.status(429).type("html").send(renderMonitorLoginHtml("Muitas tentativas. Aguarde alguns minutos."));
    return;
  }
  const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
  if (!matchesStaticToken(token)) {
    const nextAttempts = currentAttempts && currentAttempts.resetAt > now
      ? currentAttempts
      : { count: 0, resetAt: now + MONITOR_LOGIN_WINDOW_MS };
    nextAttempts.count += 1;
    monitorLoginAttempts.set(ip, nextAttempts);
    res.setHeader("Cache-Control", "no-store");
    res.status(401).type("html").send(renderMonitorLoginHtml("Token inválido. Tente novamente."));
    return;
  }
  monitorLoginAttempts.delete(ip);
  issueMonitorCookie(req, res, { type: "static", clientId: "static-token" });
  res.redirect(303, "/logs");
});

app.post("/logs/logout", (req: Request, res: Response) => {
  const cookieId = parseCookieHeader(req.headers.cookie, MONITOR_COOKIE_NAME);
  if (cookieId) monitorCookieSessions.delete(cookieId);
  clearMonitorCookie(req, res);
  res.redirect(303, "/logs/login");
});

const monitorRouter = express.Router();
monitorRouter.all(contextArchivesRoute, (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
monitorRouter.use("/logs", requireMonitorAuth);
monitorRouter.get(contextArchivesRoute, (_req, res) => {
  try {
    res.json({ archived: contextArchives.list() });
  } catch {
    res.status(503).json({ error: "Arquivo de contextos indisponível." });
  }
});
const archiveJsonParser = express.json({ limit: "1kb", inflate: false });
const archiveOrigin = new URL(PUBLIC_URL).origin;
monitorRouter.post(contextArchivesRoute, (req, res, next) => {
  const auth = res.locals.monitorAuth as AuthContext;
  if (auth.type !== "static" || req.headers.origin !== archiveOrigin) {
    res.status(403).json({ error: "A alteração exige operador e origem autorizada." });
    return;
  }
  if (!req.is("application/json")) {
    res.status(415).json({ error: "Envie a alteração em JSON." });
    return;
  }
  archiveJsonParser(req, res, (error?: { status?: number }) => {
    if (error) {
      res.status(error.status === 415 ? 415 : 400).json({ error: "Corpo JSON inválido ou acima do limite." });
      return;
    }
    next();
  });
}, (req, res) => {
  const { action, context_id: id } = req.body ?? {};
  if ((action !== "archive" && action !== "restore") || !isNamedContextId(id) || Object.keys(req.body).length !== 2) {
    res.status(400).json({ error: "Ação ou contexto inválido." });
    return;
  }
  try {
    const result = monitor.updateContextArchive(contextArchives, action, id);
    if (result === "unknown") res.status(404).json({ error: "Contexto desconhecido." });
    else if (result === "running") res.status(409).json({ error: "Este contexto tem uma chamada em andamento." });
    else if (result === "capacity") res.status(409).json({ error: "O limite de contextos arquivados foi atingido." });
    else res.json({ ok: true });
  } catch {
    res.status(503).json({ error: "Arquivo de contextos indisponível." });
  }
});
monitorRouter.use(monitor.router());
app.use(monitorRouter);

// Sessoes ativas, indexadas pelo header Mcp-Session-Id.
const transports = new Map<string, StreamableHTTPServerTransport>();
const transportContexts = new Map<string, { contextId?: string; principal: AuthContext }>();
const CONTEXT_META_KEY = "com.criaelo/mcp-context-id";
const CONTEXT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

const contextErrors = {
  CONTEXT_REQUIRED: {
    message: "Identificador de contexto obrigatorio.",
    action: "CONFIGURE_INITIALIZE_CONTEXT",
    guidance: "Configure o transporte do cliente MCP para enviar um context_id opaco e sem segredos no initialize via X-MCP-Context-Id ou params._meta[\"com.criaelo/mcp-context-id\"].",
  },
  CONTEXT_INVALID: {
    message: "Identificador de contexto invalido.",
    action: "CORRECT_TRANSPORT_CONTEXT",
    guidance: "Corrija o context_id nos metadados do transporte MCP. Use de 1 a 128 caracteres ASCII: comece com letra ou dígito e use apenas letras, dígitos ou ._~-. O valor sem_contexto é reservado. Se usar cabeçalho e _meta, informe o mesmo valor em ambos.",
  },
  CONTEXT_MISMATCH: {
    message: "O identificador de contexto nao corresponde a sessao MCP.",
    action: "REOPEN_SESSION_WITH_CONTEXT",
    guidance: "Para outro contexto, reabra a sessão MCP com o contexto desejado nos metadados do initialize. Não tente reatribuir o contexto da sessão existente.",
  },
};

interface ContextInput {
  value?: string;
  error?: "CONTEXT_INVALID";
}

function normalizeContextId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  return value !== "sem_contexto" && CONTEXT_ID_PATTERN.test(value) ? value : undefined;
}

function readContextInput(req: Request, body?: Record<string, unknown>): ContextInput {
  const meta = body?.params && typeof body.params === "object"
    ? (body.params as Record<string, unknown>)._meta
    : undefined;
  const metaValue = meta && typeof meta === "object"
    ? (meta as Record<string, unknown>)[CONTEXT_META_KEY]
    : undefined;
  const headerValue = req.headers["x-mcp-context-id"];
  const rawHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const supplied = [metaValue, rawHeader].filter((value) => value !== undefined);
  if (supplied.length === 0) return {};
  const [value, ...others] = supplied.map(normalizeContextId);
  if (!value || others.some((other) => other !== value)) {
    return { error: "CONTEXT_INVALID" };
  }
  return { value };
}

function sendContextError(res: Response, id: unknown, code: keyof typeof contextErrors): void {
  const { message, action, guidance } = contextErrors[code];
  res.status(400).json({
    jsonrpc: "2.0",
    error: { code: -32602, message, data: { code, action, guidance } },
    id: typeof id === "string" || typeof id === "number" ? id : null,
  });
}

function sessionMatches(sessionId: string | undefined, auth: AuthContext): boolean {
  const principal = sessionId ? transportContexts.get(sessionId)?.principal : undefined;
  return principal?.clientId === auth.clientId && principal.type === auth.type;
}

function closeIdleSession(sessionId: string, reason: "closed" | "expired"): void {
  const transport = transports.get(sessionId);
  transports.delete(sessionId);
  transportContexts.delete(sessionId);
  monitor.closeSession(sessionId, reason);
  if (transport) void transport.close().catch(() => undefined);
}

function evictOverflowIdleSessions(): void {
  if (!Number.isFinite(MAX_IDLE_SESSIONS) || MAX_IDLE_SESSIONS <= 0) return;
  if (transports.size <= MAX_IDLE_SESSIONS) return;
  const idleCandidates = monitor
    .getActiveSessions()
    .filter((s) => s.inFlightCount === 0 && !s.sseConnected)
    .sort((a, b) => a.lastActivityMs - b.lastActivityMs);
  while (transports.size > MAX_IDLE_SESSIONS && idleCandidates.length > 0) {
    const oldest = idleCandidates.shift()!;
    closeIdleSession(oldest.sessionId, "expired");
  }
}

// Limpeza periodica de sessoes ociosas para evitar vazamento de memoria quando clientes desconectam sem DELETE /mcp.
if (Number.isFinite(SESSION_IDLE_TTL_MS) && SESSION_IDLE_TTL_MS > 0) {
  const sweepIntervalMs = Math.min(60_000, Math.max(5_000, Math.floor(SESSION_IDLE_TTL_MS / 2)));
  setInterval(() => {
    const now = Date.now();
    for (const session of monitor.getActiveSessions()) {
      if (
        session.inFlightCount === 0 &&
        !session.sseConnected &&
        now - session.lastActivityMs > SESSION_IDLE_TTL_MS
      ) {
        closeIdleSession(session.sessionId, "expired");
      }
    }
  }, sweepIntervalMs).unref();
}

app.post(
  "/mcp",
  async (req: Request, res: Response, next) => {
    const auth = await checkAuth(req, res);
    if (!auth) return;
    (req as Request & { mcpAuth?: AuthContext }).mcpAuth = auth;
    mcpJsonParser(req, res, next);
  },
  async (req: Request, res: Response, next: NextFunction) => {
    try {
    const auth = (req as Request & { mcpAuth: AuthContext }).mcpAuth;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport = sessionId ? transports.get(sessionId) : undefined;
    const contextInput = readContextInput(req, req.body as Record<string, unknown> | undefined);

    if (!transport && isInitializeRequest(req.body)) {
      if (contextInput.error || (!pilotOnly && REQUIRE_CONTEXT_ID && !contextInput.value)) {
        sendContextError(res, (req.body as { id?: unknown })?.id, contextInput.error ?? "CONTEXT_REQUIRED");
        return;
      }
      const contextId = contextInput.value;
      const clientInfo = req.body?.params?.clientInfo as { name?: string; version?: string } | undefined;
      const protocolVersion = req.body?.params?.protocolVersion as string | undefined;
      // Nova sessao.
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports.set(id, transport!);
          transportContexts.set(id, { contextId, principal: auth });
          monitor.registerSession({
            sessionId: id,
            contextId,
            clientId: auth.clientId,
            clientName: clientInfo?.name,
            clientVersion: clientInfo?.version,
            authType: auth.type,
            remoteIp: req.ip,
            userAgent: req.headers["user-agent"],
          });
          if (LOG_PROTOCOL_EVENTS) {
            monitor.recordEvent({
              category: "mcp",
              event: "mcp.initialize",
              contextId,
              sessionId: id,
              requestId: req.body?.id ?? null,
              clientId: auth.clientId,
              remoteIp: req.ip,
              summary: `Sessao iniciada (${clientInfo?.name ?? auth.clientId}${clientInfo?.version ? ` v${clientInfo.version}` : ""})`,
              args: { protocolVersion, clientInfo },
            });
          }
          evictOverflowIdleSessions();
        },
      });
      transport.onclose = () => {
        if (transport!.sessionId) {
          const closedId = transport!.sessionId;
          transports.delete(closedId);
          transportContexts.delete(closedId);
          monitor.closeSession(closedId, "closed");
        }
      };
      await buildServer({ remoteIp: req.ip, clientId: auth.clientId, authType: auth.type, contextId }).connect(transport);
    } else if (!transport) {
      monitor.recordEvent({
        category: "mcp",
        event: "mcp.invalid_session",
        status: "error",
        sessionId: sessionId ?? null,
        clientId: auth.clientId,
        remoteIp: req.ip,
        error: "Sessao invalida ou ausente em chamada POST /mcp",
      });
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Sessao invalida: envie um request de initialize primeiro." },
        id: null,
      });
      return;
    } else {
      if (!sessionMatches(sessionId, auth)) {
        res.status(403).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32001, message: "Sessao nao autorizada." } });
        return;
      }
      if (contextInput.error) {
        sendContextError(res, req.body?.id, contextInput.error);
        return;
      }
      const boundContextId = sessionId ? transportContexts.get(sessionId)?.contextId : undefined;
      if (contextInput.value && contextInput.value !== boundContextId) {
        sendContextError(res, req.body?.id, "CONTEXT_MISMATCH");
        return;
      }
      monitor.touchSession(sessionId, { remoteIp: req.ip, clientId: auth.clientId });
      const rpcMethod = typeof req.body?.method === "string" ? req.body.method : undefined;
      if (
        LOG_PROTOCOL_EVENTS &&
        rpcMethod &&
        rpcMethod !== "tools/call" &&
        rpcMethod !== "ping" &&
        !rpcMethod.startsWith("notifications/")
      ) {
        monitor.recordEvent({
          category: "mcp",
          event: `mcp.${rpcMethod.replace(/\//g, "_")}`,
          contextId: boundContextId,
          sessionId,
          requestId: req.body?.id ?? null,
          clientId: auth.clientId,
          remoteIp: req.ip,
          summary: `Metodo MCP: ${rpcMethod}`,
        });
      }
    }

    await transport.handleRequest(req, res, req.body);
    } catch (err) {
      next(err);
    }
  },
);

// GET/DELETE para o canal de eventos SSE e encerramento de sessao.
async function handleSessionRequest(req: Request, res: Response): Promise<void> {
  const auth = await checkAuth(req, res);
  if (!auth) return;
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  const transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport) {
    res.status(400).send("Sessao invalida ou ausente.");
    return;
  }
  if (!sessionMatches(sessionId, auth)) {
    res.status(403).send("Sessao nao autorizada.");
    return;
  }
  if (req.method === "GET" && sessionId) {
    monitor.touchSession(sessionId, { sseConnected: true, remoteIp: req.ip });
    if (LOG_PROTOCOL_EVENTS) {
      monitor.recordEvent({
        category: "mcp",
        event: "mcp.sse_open",
        contextId: transportContexts.get(sessionId)?.contextId,
        sessionId,
        clientId: auth.clientId,
        remoteIp: req.ip,
        summary: "Canal SSE da sessao MCP conectado",
      });
    }
    req.on("close", () => {
      monitor.touchSession(sessionId, { sseConnected: false });
    });
  } else if (req.method === "DELETE" && sessionId) {
    monitor.recordEvent({
      category: "mcp",
      event: "mcp.session_delete",
      contextId: transportContexts.get(sessionId)?.contextId,
      sessionId,
      clientId: auth.clientId,
      remoteIp: req.ip,
      summary: "Sessao encerrada pelo cliente (DELETE /mcp)",
    });
  }
  await transport.handleRequest(req, res);
}

async function handleSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await handleSessionRequest(req, res);
  } catch (err) {
    next(err);
  }
}

app.get("/mcp", handleSession);
app.delete("/mcp", handleSession);

// Health check simples (sem auth) para probes de infraestrutura.
app.get("/health", (_req, res) =>
  res.json({ status: "ok", version: MCP_SERVER_VERSION, ...(pilot ? { mode: sharedPilot ? "run-pilot-shared" : "run-pilot" } : {}) }),
);

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const error = err instanceof Error ? err : new Error(String(err));
  const status = Number((err as { status?: unknown; statusCode?: unknown })?.statusCode ?? (err as { status?: unknown })?.status);
  const responseStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 500;
  const authenticatedMcp = Boolean((req as Request & { mcpAuth?: AuthContext }).mcpAuth);
  if (authenticatedMcp && req.path === "/mcp") {
    res.status(responseStatus).json({
      jsonrpc: "2.0",
      error: { code: responseStatus === 400 ? -32700 : -32603, message: pilot ? "Falha ao processar a requisição MCP." : error.stack ?? error.message },
      id: null,
    });
    return;
  }
  res.status(responseStatus).json({ error: "Erro interno do servidor." });
});

app.listen(PORT, HOST, () => {
  console.log(`MCP dev-agent ouvindo em http://${HOST}:${PORT}/mcp`);
  console.log(`Painel de acompanhamento em tempo real: http://${HOST}:${PORT}/logs`);
  console.log(`OAuth: issuer ${PUBLIC_URL} | ${pilotOnly ? "piloto: somente access token OAuth" : "auth via token estatico OU access token OAuth"}`);
  const runTools = "start_run, list_plan_modules, finish_run" + (executorBridge ? ", record_progress" : "");
  console.log(`Ferramentas: ${pilotOnly ? runTools : tools.map((t) => t.name).join(", ") + (sharedPilot ? "; somente OAuth: " + runTools : "")}`);
});
