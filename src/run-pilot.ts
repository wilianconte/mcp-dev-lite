import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parse } from "yaml";
import { z } from "zod";
import { MCP_SERVER_VERSION } from "./version.js";

const DAY = 86_400_000;
export const MAX_CATALOG_BYTES = 512 * 1024;
export const RAW_DAYS = 30;
export const AGGREGATE_DAYS = 180;
export const PLAN_CATALOG = "/root/repos/plan/catalog.yaml";
export const runIdSchema = z.uuidv4();
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/);
const chatUrlSchema = z.string().max(512).regex(/^https:\/\/chatgpt\.com\/g\/g-p-[a-f0-9]{32}(?:-[a-z0-9-]+)?\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const moduleId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const moduleList = z.array(moduleId).max(200).refine((v) => new Set(v).size === v.length);
const snapshotSchema = z.strictObject({ sha256: z.string().regex(/^[a-f0-9]{64}$/), modules: moduleList });
export const finishSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ok"), readReceipt: runIdSchema, modules: moduleList }),
  z.strictObject({ status: z.enum(["failed", "blocked"]), code: z.enum(["cannot_complete", "source_unavailable", "tool_error"]) }),
]);
const reserveSchema = z.strictObject({ runId: runIdSchema, taskId: label, bindingId: label, chatUrl: chatUrlSchema, writer: label,
  deadlineMs: z.number().int().safe() });
export const releaseReasonSchema = z.enum(["operator_reconciled", "chat_idle_confirmed", "cancelled"]);
const catalogSchema = z.object({ schema_version: z.literal(1), modules: z.array(z.object({ id: moduleId })).max(200),
  initiatives: z.array(z.object({ module: moduleId, status: z.string().min(1).max(40) })).max(5000) });

type Finish = z.infer<typeof finishSchema>;
type Snapshot = z.infer<typeof snapshotSchema>;
type Submission = { receipt: string; reportedAtMs: number; status: Finish["status"]; value: Finish };
type RunRow = {
  id: string; task: string; binding: string; chat_url: string; writer: string; version: string; created_at: number;
  deadline: number; snapshot: string; delivery: "pending" | "ambiguous" | "confirmed"; event_id: string | null;
  delivered_at: number | null; started_at: number | null; start_receipt: string | null; read_at: number | null;
  read_receipt: string | null; submitted: string | null; submitted_at: number | null;
  validation: "accepted" | "rejected" | null; validated_at: number | null; released_at: number | null;
  release_code: z.infer<typeof releaseReasonSchema> | null; ever_ambiguous: number;
};

export class RunPilotError extends Error {}
function reject(code: string): never { throw new RunPilotError(code); }
function day(ms: number): string { return new Date(ms).toISOString().slice(0, 10); }
function dateKey(input: string): string {
  const ms = Date.parse(input + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || !Number.isFinite(ms) || day(ms) !== input) reject("INVALID_DATE");
  return input;
}

export function readCatalogBytes(filename = PLAN_CATALOG): Buffer {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_CATALOG_BYTES)) reject("CATALOG_NOT_ALLOWED");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n === 0) reject("CATALOG_CHANGED");
      offset += n;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) reject("CATALOG_CHANGED");
    return bytes;
  } finally { closeSync(fd); }
}

export function snapshotFromCatalogBytes(bytes: Buffer): Snapshot {
  if (bytes.length > MAX_CATALOG_BYTES) reject("CATALOG_TOO_LARGE");
  const parsed = catalogSchema.parse(parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), { maxAliasCount: 0 }));
  const declared = new Set(parsed.modules.map((m) => m.id));
  if (declared.size !== parsed.modules.length || parsed.initiatives.some((i) => !declared.has(i.module))) reject("CATALOG_INVALID");
  const modules = [...new Set(parsed.initiatives.filter((i) => i.status === "EXECUTING").map((i) => i.module))].sort();
  return { sha256: createHash("sha256").update(bytes).digest("hex"), modules };
}

export function loadPlanSnapshot(filename = PLAN_CATALOG): Snapshot {
  return snapshotFromCatalogBytes(readCatalogBytes(filename));
}

// Stored counters + sums are additive across day/version and survive loss of raw records.
function counters() {
  return { runs: 0, delivered: 0, ambiguous: 0, started: 0, read: 0, reported: 0, failed: 0, blocked: 0,
    accepted: 0, rejected: 0, unresolved: 0, deadlineExceeded: 0, open: 0,
    deliveryMsSum: 0, deliverySamples: 0, startMsSum: 0, startSamples: 0,
    executionMsSum: 0, executionSamples: 0, validationMsSum: 0, validationSamples: 0,
    endToEndMsSum: 0, endToEndSamples: 0 };
}
type Counters = ReturnType<typeof counters>;
const COUNTER_KEYS = Object.keys(counters()) as (keyof Counters)[];
function add(target: Counters, source: Counters): Counters {
  for (const k of COUNTER_KEYS) target[k] += source[k] ?? 0;
  return target;
}

function summarize(r: RunRow, now: number): Counters {
  const c = counters();
  const reported = r.submitted ? (JSON.parse(r.submitted) as Submission).status : null;
  const observed = r.released_at ?? now;
  c.runs = 1;
  c.delivered = Number(r.delivery === "confirmed");
  c.ambiguous = r.ever_ambiguous;
  c.started = Number(r.started_at !== null);
  c.read = Number(r.read_at !== null);
  c.reported = Number(reported !== null);
  c.failed = Number(reported === "failed");
  c.blocked = Number(reported === "blocked");
  c.accepted = Number(r.validation === "accepted");
  c.rejected = Number(r.validation === "rejected");
  c.open = Number(r.released_at === null);
  c.unresolved = Number(r.released_at !== null && r.validation === null && reported !== "failed" && reported !== "blocked");
  c.deadlineExceeded = Number(deliveryOverdue(r, observed) || startOverdue(r, observed) ||
    (r.submitted_at ?? observed) >= r.deadline || (r.submitted_at !== null && reported === "ok" && (r.validated_at ?? observed) >= r.submitted_at + 120_000));
  if (r.delivered_at !== null) { c.deliverySamples = 1; c.deliveryMsSum = r.delivered_at - r.created_at; }
  if (r.started_at !== null) { c.startSamples = 1; c.startMsSum = r.started_at - r.created_at; }
  if (r.submitted_at !== null && r.started_at !== null) { c.executionSamples = 1; c.executionMsSum = r.submitted_at - r.started_at; }
  if (r.validated_at !== null && r.submitted_at !== null) { c.validationSamples = 1; c.validationMsSum = r.validated_at - r.submitted_at; }
  if (r.validated_at !== null && r.validation === "accepted") { c.endToEndSamples = 1; c.endToEndMsSum = r.validated_at - r.created_at; }
  return c;
}

function deliveryDue(r: RunRow) { return Math.min(r.deadline, r.created_at + 60_000); }
function startDue(r: RunRow) { return Math.min(r.deadline, r.created_at + 180_000); }
function deliveryOverdue(r: RunRow, at: number) { return (r.delivered_at ?? at) >= deliveryDue(r); }
function startOverdue(r: RunRow, at: number) { return (r.started_at ?? at) >= startDue(r); }

export function privateRunDirectory(dir: string): string {
  if (!path.isAbsolute(dir) || dir === "/") reject("INVALID_RUN_DATA_DIR");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || realpathSync(dir) !== dir ||
    (process.getuid && stat.uid !== process.getuid())) reject("RUN_DATA_DIR_NOT_PRIVATE");
  return dir;
}

export function openRunStore(filename: string, clock: () => number = Date.now) {
  if (path.basename(filename) !== "runs.sqlite") reject("INVALID_RUN_DATABASE");
  privateRunDirectory(path.dirname(filename));
  const fd = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) reject("RUN_DATABASE_NOT_PRIVATE");
  } finally { closeSync(fd); }
  const db = new DatabaseSync(filename);
  function atom<T>(f: () => T, write = true): T {
    db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try { const result = f(); db.exec("COMMIT"); return result; } catch (e) { db.exec("ROLLBACK"); throw e; }
  }
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON");
    atom(() => {
      const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (version === 1) return;
      if (version !== 0) reject("RUN_DATABASE_SCHEMA_UNSUPPORTED");
      db.exec(`CREATE TABLE runs (
        id TEXT PRIMARY KEY, task TEXT NOT NULL, binding TEXT NOT NULL, chat_url TEXT NOT NULL, writer TEXT NOT NULL, version TEXT NOT NULL,
        created_at INTEGER NOT NULL, deadline INTEGER NOT NULL, snapshot TEXT NOT NULL, delivery TEXT NOT NULL DEFAULT 'pending',
        event_id TEXT UNIQUE, delivered_at INTEGER, started_at INTEGER, start_receipt TEXT, read_at INTEGER, read_receipt TEXT,
        submitted TEXT, submitted_at INTEGER, validation TEXT, validated_at INTEGER, released_at INTEGER, release_code TEXT,
        ever_ambiguous INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX one_pilot_run ON runs((1)) WHERE released_at IS NULL;
      CREATE INDEX runs_created_at ON runs(created_at);
      CREATE INDEX runs_released_at ON runs(released_at);
      CREATE TABLE daily_rollup (day TEXT NOT NULL, version TEXT NOT NULL, counters TEXT NOT NULL, PRIMARY KEY(day, version));
      PRAGMA user_version=1;`);
    });
  } catch (e) { db.close(); throw e; }

  function row(id: string): RunRow | undefined {
    return db.prepare("SELECT * FROM runs WHERE id=?").get(runIdSchema.parse(id)) as RunRow | undefined;
  }
  const local = (id: string) => row(id) ?? reject("RUN_NOT_FOUND");
  function owned(id: string, writer: string): RunRow {
    const r = row(id);
    if (!r || r.writer !== writer || r.released_at !== null) reject("RUN_NOT_AVAILABLE");
    return r;
  }
  function allowProgress(r: RunRow) {
    if (clock() >= r.deadline) reject("RUN_EXPIRED");
    if (r.submitted !== null) reject("RUN_ALREADY_REPORTED");
  }
  function readResult(r: RunRow) {
    const snapshot = JSON.parse(r.snapshot) as Snapshot;
    return { receipt: r.read_receipt!, snapshotSha256: snapshot.sha256, modules: snapshot.modules };
  }
  function status(id: string) {
    const r = local(id); const now = clock();
    const result = r.submitted ? JSON.parse(r.submitted) as Submission : null;
    const milestone = r.released_at !== null ? "released" : r.validation !== null ? "validated"
      : result ? (r.delivery === "confirmed" ? "result_reported" : "result_waiting_for_delivery")
        : now >= r.deadline ? "deadline_exceeded" : r.read_at !== null ? "awaiting_result"
          : r.started_at !== null ? "awaiting_read" : r.delivery === "confirmed" ? "awaiting_luisy" : "delivery";
    return { schemaVersion: 1, runId: r.id, taskId: r.task, bindingId: r.binding, version: r.version,
      chatUrl: r.chat_url, chatOrigin: "unattested", waiting: milestone, delivery: r.delivery, eventId: r.event_id, result,
      validation: r.validation, releasedAtMs: r.released_at, releaseCode: r.release_code,
      createdAtMs: r.created_at, deadlineMs: r.deadline, deliveredAtMs: r.delivered_at, startedAtMs: r.started_at,
      readAtMs: r.read_at, validatedAtMs: r.validated_at, deliveryDueMs: deliveryDue(r), startDueMs: startDue(r),
      alerts: { deliveryOverdue: r.delivered_at === null && now >= deliveryDue(r), startOverdue: r.started_at === null && now >= startDue(r),
        resultOverdue: !result && now >= r.deadline, verificationOverdue: !!result && result.status === "ok" && r.validation === null && now >= result.reportedAtMs + 120_000 },
    };
  }

  return {
    close: () => db.close(),
    writerIsReserved(writer: string): boolean {
      return !!db.prepare("SELECT 1 FROM runs WHERE released_at IS NULL AND writer=?").get(writer);
    },
    active() {
      const activeId = db.prepare("SELECT id FROM runs WHERE released_at IS NULL").get()?.id;
      return typeof activeId === "string" ? status(activeId) : null;
    },
    reserve(input: z.infer<typeof reserveSchema>, loadSnapshot: () => Snapshot) {
      const v = reserveSchema.parse(input);
      return atom(() => {
        const existing = row(v.runId);
        if (existing) {
          if (existing.task !== v.taskId || existing.binding !== v.bindingId || existing.chat_url !== v.chatUrl || existing.writer !== v.writer || existing.deadline !== v.deadlineMs) reject("RESERVATION_CONFLICT");
          return status(v.runId);
        }
        const now = clock();
        if (v.deadlineMs <= now || v.deadlineMs > now + DAY) reject("INVALID_RUN_DEADLINE");
        if (db.prepare("SELECT 1 FROM runs WHERE released_at IS NULL").get()) reject("CHAT_RESERVED");
        const snapshot = snapshotSchema.parse(loadSnapshot());
        snapshot.modules.sort();
        if (clock() >= v.deadlineMs) reject("INVALID_RUN_DEADLINE");
        db.prepare("INSERT INTO runs(id,task,binding,chat_url,writer,version,created_at,deadline,snapshot) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(v.runId, v.taskId, v.bindingId, v.chatUrl, v.writer, MCP_SERVER_VERSION, now, v.deadlineMs, JSON.stringify(snapshot));
        return status(v.runId);
      });
    },
    status,
    recordDelivery(id: string, delivery: "confirmed" | "ambiguous", eventId: string | null) {
      z.enum(["confirmed", "ambiguous"]).parse(delivery);
      if (eventId !== null) label.parse(eventId);
      if (delivery === "confirmed" && !eventId) reject("EVENT_ID_REQUIRED");
      return atom(() => {
        const r = local(id);
        if (r.delivery === delivery && r.event_id === eventId) return status(id);
        if (r.released_at !== null) reject("RUN_NOT_AVAILABLE");
        if (r.delivery === "confirmed" || (r.event_id && r.event_id !== eventId)) reject("DELIVERY_CONFLICT");
        if (eventId && db.prepare("SELECT 1 FROM runs WHERE event_id=? AND id<>?").get(eventId, id)) reject("DELIVERY_CONFLICT");
        db.prepare("UPDATE runs SET delivery=?,event_id=?,delivered_at=?,ever_ambiguous=? WHERE id=?")
          .run(delivery, eventId, delivery === "confirmed" ? clock() : null, Number(delivery === "ambiguous" || r.ever_ambiguous === 1), id);
        return status(id);
      });
    },
    start(id: string, writer: string) {
      return atom(() => {
        const r = owned(id, writer);
        if (r.start_receipt) return { receipt: r.start_receipt };
        allowProgress(r);
        const receipt = randomUUID();
        db.prepare("UPDATE runs SET started_at=?,start_receipt=? WHERE id=?").run(clock(), receipt, id);
        return { receipt };
      });
    },
    listModules(id: string, writer: string) {
      return atom(() => {
        const r = owned(id, writer);
        if (r.read_receipt) return readResult(r);
        allowProgress(r);
        if (!r.start_receipt) reject("START_REQUIRED");
        const receipt = randomUUID();
        db.prepare("UPDATE runs SET read_at=?,read_receipt=? WHERE id=?").run(clock(), receipt, id);
        return readResult({ ...r, read_receipt: receipt });
      });
    },
    finish(id: string, writer: string, input: Finish) {
      const v = finishSchema.parse(input);
      if (v.status === "ok") v.modules.sort();
      return atom(() => {
        const r = owned(id, writer);
        if (r.submitted) {
          const old = JSON.parse(r.submitted) as Submission;
          if (JSON.stringify(old.value) !== JSON.stringify(v)) reject("RESULT_CONFLICT");
          return { receipt: old.receipt, status: old.status };
        }
        allowProgress(r);
        if (!r.start_receipt) reject("START_REQUIRED");
        if (v.status === "ok" && (!r.read_receipt || v.readReceipt !== r.read_receipt)) reject("READ_RECEIPT_REQUIRED");
        const record: Submission = { receipt: randomUUID(), status: v.status, value: v, reportedAtMs: clock() };
        db.prepare("UPDATE runs SET submitted=?,submitted_at=? WHERE id=?").run(JSON.stringify(record), record.reportedAtMs, id);
        return { receipt: record.receipt, status: record.status };
      });
    },
    verify(id: string) {
      return atom(() => {
        const r = local(id);
        if (r.validation) return status(id);
        if (r.released_at !== null) reject("RUN_NOT_AVAILABLE");
        if (r.delivery !== "confirmed") reject("DELIVERY_NOT_CONFIRMED");
        if (!r.submitted) reject("RESULT_REQUIRED");
        const result = JSON.parse(r.submitted) as Submission;
        const snapshot = JSON.parse(r.snapshot) as Snapshot;
        if (result.value.status !== "ok") return status(id);
        const matches = result.value.readReceipt === r.read_receipt && JSON.stringify(result.value.modules) === JSON.stringify(snapshot.modules);
        db.prepare("UPDATE runs SET validation=?,validated_at=? WHERE id=?").run(matches ? "accepted" : "rejected", clock(), id);
        return status(id);
      });
    },
    release(id: string, reason: z.infer<typeof releaseReasonSchema>) {
      releaseReasonSchema.parse(reason);
      return atom(() => {
        const r = local(id);
        if (r.released_at !== null) {
          if (r.release_code !== reason) reject("RELEASE_CONFLICT");
          return status(id);
        }
        db.prepare("UPDATE runs SET released_at=?,release_code=? WHERE id=?").run(clock(), reason, id);
        return status(id);
      });
    },
    kpis(from: string, to: string) {
      dateKey(from); dateKey(to);
      if (from >= to || Date.parse(to) - Date.parse(from) > AGGREGATE_DAYS * DAY) reject("INVALID_KPI_WINDOW");
      return atom(() => {
        const buckets = new Map<string, { day: string; version: string } & Counters>();
        const merge = (d: string, version: string, c: Counters) => {
          const key = d + ":" + version;
          if (!buckets.has(key)) buckets.set(key, { day: d, version, ...counters() });
          add(buckets.get(key)!, c);
        };
        for (const a of db.prepare("SELECT * FROM daily_rollup WHERE day>=? AND day<?").all(from, to)) merge(String(a.day), String(a.version), JSON.parse(String(a.counters)) as Counters);
        const now = clock();
        for (const r of db.prepare("SELECT * FROM runs WHERE created_at>=? AND created_at<?").iterate(Date.parse(from), Date.parse(to))) {
          const item = r as RunRow; merge(day(item.created_at), item.version, summarize(item, now));
        }
        return [...buckets.values()].sort((a, b) => a.day.localeCompare(b.day) || a.version.localeCompare(b.version));
      }, false);
    },
    retention(apply = false) {
      return atom(() => {
        const now = clock(), cutoff = now - RAW_DAYS * DAY, aggregateCutoff = day(now - AGGREGATE_DAYS * DAY);
        const rawRuns = Number(db.prepare("SELECT count(*) AS n FROM runs WHERE released_at<=?").get(cutoff)?.n);
        const aggregateDays = Number(db.prepare("SELECT count(*) AS n FROM daily_rollup WHERE day<?").get(aggregateCutoff)?.n);
        if (apply) {
          const read = db.prepare("SELECT counters FROM daily_rollup WHERE day=? AND version=?");
          const save = db.prepare("INSERT INTO daily_rollup(day,version,counters) VALUES(?,?,?) ON CONFLICT(day,version) DO UPDATE SET counters=excluded.counters");
          for (const raw of db.prepare("SELECT * FROM runs WHERE released_at<=?").iterate(cutoff)) {
            const r = raw as RunRow, d = day(r.created_at);
            if (d < aggregateCutoff) continue;
            const previous = read.get(d, r.version);
            const total = previous ? JSON.parse(String(previous.counters)) as Counters : counters();
            save.run(d, r.version, JSON.stringify(add(total, summarize(r, now))));
          }
          db.prepare("DELETE FROM runs WHERE released_at<=?").run(cutoff);
          db.prepare("DELETE FROM daily_rollup WHERE day<?").run(aggregateCutoff);
        }
        return { rawRuns, aggregateDays, rawDays: RAW_DAYS, aggregateRetentionDays: AGGREGATE_DAYS, applied: apply };
      }, apply);
    },
  };
}

export type RunStore = ReturnType<typeof openRunStore>;

export function registerRunTools(server: McpServer, store: RunStore, writer: string | undefined, call: (
  tool: string, runId: string, extra: { sessionId?: string; requestId: string | number }, handle: () => unknown,
) => Promise<CallToolResult>): void {
  const principal = () => writer ?? reject("RUN_NOT_AVAILABLE");
  server.registerTool("start_run", { description: "Registra o início da tentativa autorizada.", inputSchema: { run_id: runIdSchema } },
    (args, extra) => call("start_run", args.run_id, extra, () => store.start(args.run_id, principal())));
  server.registerTool("list_plan_modules", { description: "Lista os módulos EXECUTING no snapshot da tentativa e emite seu recibo.",
    inputSchema: { run_id: runIdSchema } },
    (args, extra) => call("list_plan_modules", args.run_id, extra, () => store.listModules(args.run_id, principal())));
  server.registerTool("finish_run", { description: "Publica o resultado da tentativa. Envie somente após a consulta, com seu recibo e a lista completa.",
    inputSchema: { run_id: runIdSchema, result: finishSchema } },
    (args, extra) => call("finish_run", args.run_id, extra, () => store.finish(args.run_id, principal(), args.result)));
}
