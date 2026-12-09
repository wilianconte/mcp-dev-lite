import { appendFile, chmod, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { MCP_SERVER_VERSION } from "./version.js";

export { MCP_SERVER_VERSION } from "./version.js";

const SENSITIVE_KEY = /(authorization|password|passwd|token|secret|api[_-]?key|credential|cookie)/i;
const MAX_STRING_CHARS = 2_000;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 100;
const DEFAULT_MAX_AUDIT_FILE_BYTES = 20 * 1024 * 1024;

function redactSecretsInString(value: string): string {
  return value
    .replace(/(bearer\s+)[^\s\"']+/gi, "$1[REDACTED]")
    .replace(
      /((?:password|passwd|token|secret|api[_-]?key|authorization)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&;]+)/gi,
      "$1[REDACTED]",
    );
}

export function truncateString(value: string, maxChars = MAX_STRING_CHARS): string {
  const redacted = redactSecretsInString(value);
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars)}...[truncated ${redacted.length - maxChars} chars]`;
}

export function sanitizeAuditValue(value: unknown, key = ""): unknown {
  if (SENSITIVE_KEY.test(key)) return "[REDACTED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return truncateString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeAuditValue(item));
    if (value.length > MAX_ARRAY_ITEMS) items.push(`[truncated ${value.length - MAX_ARRAY_ITEMS} items]`);
    return items;
  }
  if (typeof value === "object") {
    const recordObj = value as Record<string, unknown>;
    const keys = Object.keys(recordObj);
    const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
    const result: Record<string, unknown> = {};
    for (let i = 0; i < limit; i += 1) {
      const childKey = keys[i];
      result[childKey] = sanitizeAuditValue(recordObj[childKey], childKey);
    }
    if (keys.length > MAX_OBJECT_KEYS) {
      result.__truncated_keys = true;
    }
    return result;
  }
  return String(value);
}

export interface ToolResultSummary {
  is_error: boolean;
  outcome: ToolOutcome;
  content_types: string[];
  text_chars: number;
  image_base64_chars: number;
  job_id?: string;
  job_id_autocorrected_from?: string;
  compacted_watch_frames?: number;
  exit_code?: number | string;
  job_status?: string;
  job_outcome?: ToolOutcome;
  next_offset?: number;
  next_stderr_offset?: number;
  artifact_id?: string;
  timed_out?: boolean;
  preview?: string;
}

export type ToolOutcome =
  | "success"
  | "tool_error"
  | "command_nonzero_exit"
  | "timeout"
  | "killed"
  | "output_limit"
  | "running";

export function isCommandTool(tool: string): boolean {
  return tool === "run_command" || tool === "start_command" || tool === "poll_command";
}

export function summarizeToolResult(result: CallToolResult, includePreview = false, tool = "run_command"): ToolResultSummary {
  let textChars = 0;
  let imageBase64Chars = 0;
  let jobId: string | undefined;
  let jobIdAutocorrectedFrom: string | undefined;
  let compactedWatchFrames: number | undefined;
  let exitCode: number | string | undefined;
  let jobStatus: string | undefined;
  let nextOffset: number | undefined;
  let nextStderrOffset: number | undefined;
  let timedOut = false;
  const contentTypes: string[] = [];
  const textSnippets: string[] = [];
  for (const item of result.content ?? []) {
    contentTypes.push(item.type);
    if (item.type === "text") {
      textChars += item.text.length;
      if (includePreview && textSnippets.length < 3) textSnippets.push(item.text);
      if (!isCommandTool(tool)) continue;
      const header = item.text.split(/^stdout:|^stderr[: (]/m, 1)[0];
      if (jobId === undefined) {
        const jobMatch = header.match(/^job_id:\s*([0-9a-f-]{36})\b/m);
        if (jobMatch) {
          jobId = jobMatch[1];
        }
      }
      if (jobIdAutocorrectedFrom === undefined) {
        const autoMatch = header.match(/^job_id_autocorrected_from:\s*(\S+)/m);
        if (autoMatch) {
          jobIdAutocorrectedFrom = autoMatch[1];
        }
      }
      if (compactedWatchFrames === undefined) {
        const framesMatch = header.match(/^compacted_watch_frames:\s*(\d+)/m);
        if (framesMatch) {
          compactedWatchFrames = Number(framesMatch[1]);
        }
      }
      if (jobStatus === undefined) {
        const statusMatch = header.match(/^status:\s*(running|completed|timed_out|output_limit|killed)\b/m);
        if (statusMatch) {
          jobStatus = statusMatch[1];
        }
      }
      if (nextOffset === undefined) {
        const nextOffMatch = header.match(/^next_offset:\s*(\d+)\b/m);
        if (nextOffMatch) {
          nextOffset = Number(nextOffMatch[1]);
        }
      }
      if (nextStderrOffset === undefined) {
        const nextErrMatch = header.match(/^next_stderr_offset:\s*(\d+)\b/m);
        if (nextErrMatch) {
          nextStderrOffset = Number(nextErrMatch[1]);
        }
      }
      if (exitCode === undefined) {
        const match = header.match(/^exit[_ ]code:\s*([^\s(]+)(?:\s*\(([^)]+)\))?/m);
        if (match) {
          const rawCode = match[1];
          if (rawCode === "running") {
            if (!jobStatus) jobStatus = "running";
          } else {
            exitCode = /^-?\d+$/.test(rawCode) ? Number(rawCode) : rawCode;
            if (rawCode === "timeout" || (match[2] && match[2].includes("timeout"))) {
              timedOut = true;
            }
          }
        }
      }

    }
    if (item.type === "image") imageBase64Chars += item.data.length;
  }
  const outcome: ToolOutcome = result.isError === true
    ? "tool_error"
    : timedOut || exitCode === "timeout" || jobStatus === "timed_out"
      ? "timeout"
      : exitCode === "killed" || jobStatus === "killed"
        ? "killed"
        : exitCode === "output_limit" || jobStatus === "output_limit"
          ? "output_limit"
          : typeof exitCode === "number" && exitCode !== 0
            ? "command_nonzero_exit"
            : jobStatus === "running" || exitCode === "running"
              ? "running"
              : "success";
  const summary: ToolResultSummary = {
    is_error: result.isError === true,
    outcome: tool === "poll_command" && !result.isError ? "success" : outcome,
    ...(tool === "poll_command" && !result.isError ? { job_outcome: outcome } : {}),
    ...(typeof result._meta?.artifact_id === "string" ? { artifact_id: result._meta.artifact_id } : {}),
    content_types: contentTypes,
    text_chars: textChars,
    image_base64_chars: imageBase64Chars,
    ...(jobId !== undefined ? { job_id: jobId } : {}),
    ...(jobIdAutocorrectedFrom !== undefined ? { job_id_autocorrected_from: jobIdAutocorrectedFrom } : {}),
    ...(compactedWatchFrames !== undefined ? { compacted_watch_frames: compactedWatchFrames } : {}),
    ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
    ...(jobStatus !== undefined ? { job_status: jobStatus } : {}),
    ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
    ...(nextStderrOffset !== undefined ? { next_stderr_offset: nextStderrOffset } : {}),
    ...(timedOut ? { timed_out: true } : {}),
  };
  if (includePreview && textSnippets.length > 0) {
    summary.preview = truncateString(textSnippets.join("\n"), 1_200);
  }
  return summary;
}

export interface ToolAuditEvent {
  tool: string;
  args: Record<string, unknown>;
  version?: string;
  contextId?: string;
  sessionId?: string;
  requestId?: string | number;
  clientId?: string;
  remoteIp?: string;
  result?: CallToolResult;
  error?: unknown;
  startedAtMs: number;
}

export function auditLogPath(): string | null {
  const configured = process.env.MCP_AUDIT_LOG_PATH?.trim();
  if (configured?.toLowerCase() === "false") return null;
  if (configured) {
    return path.resolve(configured.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
  }
  const dataDir = process.env.MCP_DATA_DIR?.trim();
  if (dataDir) {
    return path.join(path.resolve(dataDir), "audit.jsonl");
  }
  return path.resolve(process.cwd(), "data", "audit.jsonl");
}

function shouldWriteStderr(): boolean {
  return process.env.MCP_AUDIT_STDERR?.toLowerCase() !== "false";
}

// Cache de caminhos já preparados (mkdir 0700 + chmod 0600) e tamanho estimado em bytes para rotacao sem stat extra por chamada.
const preparedAuditPaths = new Set<string>();
const auditFileSizes = new Map<string, number>();
const auditWriteQueues = new Map<string, Promise<void>>();

export interface AuditWriteStats {
  writes: number;
  failures: number;
  totalWriteMs: number;
  lastWriteMs: number;
  lastError?: string;
}

const auditWriteStats: AuditWriteStats = {
  writes: 0,
  failures: 0,
  totalWriteMs: 0,
  lastWriteMs: 0,
};

export function getAuditWriteStats(): AuditWriteStats {
  return { ...auditWriteStats };
}

async function appendAuditLine(target: string, line: string): Promise<void> {
  const startedAtMs = Date.now();
  try {
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    const maxAuditBytes = Number(process.env.MCP_AUDIT_MAX_BYTES ?? DEFAULT_MAX_AUDIT_FILE_BYTES);

    if (!preparedAuditPaths.has(target)) {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await chmod(path.dirname(target), 0o700);
      const existingStat = await stat(target).catch(() => null);
      auditFileSizes.set(target, existingStat?.size ?? 0);
      preparedAuditPaths.add(target);
    }

    let currentBytes = auditFileSizes.get(target) ?? 0;
    if (Number.isFinite(maxAuditBytes) && maxAuditBytes > 0 && currentBytes > 0 && currentBytes + lineBytes > maxAuditBytes) {
      await rename(target, `${target}.1`).catch(() => undefined);
      await chmod(`${target}.1`, 0o600).catch(() => undefined);
      currentBytes = 0;
    }

    await appendFile(target, `${line}\n`, { encoding: "utf8", mode: 0o600 });
    if (currentBytes === 0) {
      await chmod(target, 0o600);
    }
    auditFileSizes.set(target, currentBytes + lineBytes);
    auditWriteStats.writes += 1;
    auditWriteStats.lastWriteMs = Math.max(0, Date.now() - startedAtMs);
    auditWriteStats.totalWriteMs += auditWriteStats.lastWriteMs;
  } catch (err) {
    preparedAuditPaths.delete(target);
    auditFileSizes.delete(target);
    const message = err instanceof Error ? err.message : String(err);
    auditWriteStats.failures += 1;
    auditWriteStats.lastWriteMs = Math.max(0, Date.now() - startedAtMs);
    auditWriteStats.totalWriteMs += auditWriteStats.lastWriteMs;
    auditWriteStats.lastError = message;
    console.error(`[audit] falha ao gravar ${target}: ${message}`);
  }
}

export async function auditToolCall(event: ToolAuditEvent): Promise<void> {
  const finishedAtMs = Date.now();
  const record = {
    timestamp: new Date(finishedAtMs).toISOString(),
    version: event.version ?? MCP_SERVER_VERSION,
    event: "mcp.tool_call",
    tool: event.tool,
    context_id: event.contextId ?? null,
    session_id: event.sessionId ?? null,
    request_id: event.requestId ?? null,
    client_id: event.clientId ?? null,
    remote_ip: event.remoteIp ?? null,
    duration_ms: Math.max(0, finishedAtMs - event.startedAtMs),
    args: sanitizeAuditValue(event.args),
    ...(event.result ? { result: summarizeToolResult(event.result, false, event.tool) } : {}),
    ...(event.error
      ? { error: truncateString(event.error instanceof Error ? event.error.message : String(event.error)) }
      : {}),
  };
  const line = JSON.stringify(record);

  if (shouldWriteStderr()) console.error(`[audit] ${line}`);

  const target = auditLogPath();
  if (!target) return;
  const previous = auditWriteQueues.get(target) ?? Promise.resolve();
  const current = previous.then(() => appendAuditLine(target, line));
  auditWriteQueues.set(target, current);
  try {
    await current;
  } finally {
    if (auditWriteQueues.get(target) === current) auditWriteQueues.delete(target);
  }
}
