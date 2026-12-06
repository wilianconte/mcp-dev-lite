import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync,
  rmdirSync, statfsSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { auditLogPath } from "./audit.js";
import { RunPilotError } from "./run-pilot.js";

const DAY_MS = 86_400_000;
const MAX_AUDIT_BYTES = 40n * 1024n * 1024n;
const MAX_LEDGER_BYTES = 64n * 1024n * 1024n;
const TMPFS_MAGIC = 0x01021994;
const taskId = /^task:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const releaseVersion = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
const catalogTools = new Set(["start_run", "list_plan_modules", "finish_run"]);
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type Attempt = {
  id: string; task: string; writer: string; version: string; created_at: number; started_at: number; deadline: number;
  submitted_at: number | null; submittedStatus: string | null; validation: string | null;
  validated_at: number | null; released_at: number | null;
};
type Cohort = { starts: number; legacy: number; tasks: Map<string, Attempt[]> };
type AuditStatus = "disabled" | "unavailable" | "degraded" | "available";
type Evidence = { attempt: Attempt; calls: number; start: boolean; finish: boolean };
type AuditCapture = { status: "available"; files: string[]; before: (BigIntStats | null)[] }
  | { status: Exclude<AuditStatus, "available"> };

function utcDay(value: string) {
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : NaN;
}

function ownedPrivate(stat: BigIntStats) {
  return (stat.mode & 0o077n) === 0n && (process.getuid === undefined || stat.uid === BigInt(process.getuid()));
}

function statIfPresent(file: string) {
  try { return lstatSync(file, { bigint: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
}

function sameFile(a: BigIntStats | null, b: BigIntStats | null) {
  return a === null || b === null ? a === b : a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function sameDirectory(a: BigIntStats, b: BigIntStats | null) {
  return b !== null && b.isDirectory() && ownedPrivate(b) && a.dev === b.dev && a.ino === b.ino;
}

function openDirectoryNoLinks(dir: string): number {
  const flags = readFlags | constants.O_DIRECTORY;
  let fd = openSync("/", flags);
  try {
    // O_NOFOLLOW applies to the last component only. Make each component the last
    // one, anchored to the already opened parent, so no ancestor link is followed.
    for (const component of dir.slice(1).split("/")) {
      const previous = fd;
      fd = openSync(`/proc/self/fd/${previous}/${component}`, flags);
      closeSync(previous);
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function openLedgerSnapshot(filename: string, now: () => number, stillBound: () => boolean) {
  const fd = openSync(filename, readFlags);
  let scratch: string | undefined;
  let db: DatabaseSync | undefined;
  try {
    const file = fstatSync(fd, { bigint: true });
    const hasSidecars = () => ["-journal", "-wal", "-shm"].some(suffix => statIfPresent(filename + suffix));
    if (!file.isFile() || file.nlink !== 1n || !ownedPrivate(file) || file.size > MAX_LEDGER_BYTES || hasSidecars()) throw new Error();
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, header.length, 0) !== header.length || header[18] !== 1 || header[19] !== 1) throw new Error();

    // SQLite opens by name, not by fd. Copy only the verified inode, to a bounded private tmpfs file.
    // A rollback-journal writer must either leave a sidecar or change the source file's metadata.
    if (statfsSync("/dev/shm").type !== TMPFS_MAGIC) throw new Error();
    scratch = mkdtempSync("/dev/shm/mcp-task-kpis-");
    const copy = path.join(scratch, "snapshot.sqlite");
    const output = openSync(copy, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const buffer = Buffer.alloc(128 * 1024);
      const total = Number(file.size);
      for (let offset = 0; offset < total;) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, total - offset), offset);
        if (count <= 0) throw new Error();
        for (let copied = 0; copied < count;) {
          const n = writeSync(output, buffer, copied, count - copied);
          if (n <= 0) throw new Error();
          copied += n;
        }
        offset += count;
      }
    } finally { closeSync(output); }
    const snapshot = now();
    if (!stillBound() || hasSidecars() || !sameFile(file, fstatSync(fd, { bigint: true })) ||
      !sameFile(file, statIfPresent(filename))) throw new Error();

    db = new DatabaseSync(copy, { readOnly: true });
    unlinkSync(copy);
    rmdirSync(scratch);
    scratch = undefined;
    return { db, snapshot };
  } catch (e) {
    db?.close();
    throw e;
  } finally {
    closeSync(fd);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

function readLedger(dir: string, from: number, to: number, now: () => number) {
  try {
    if (!path.isAbsolute(dir) || dir === "/" || path.resolve(dir) !== dir) throw new Error();
    const parent = lstatSync(dir, { bigint: true });
    if (!parent.isDirectory() || !ownedPrivate(parent) || realpathSync(dir) !== dir) throw new Error();
    const dirFd = openDirectoryNoLinks(dir);
    let captured;
    try {
      if (!sameDirectory(parent, fstatSync(dirFd, { bigint: true }))) throw new Error();
      // Resolve the filename from the pinned directory descriptor, not a replaceable ancestor path.
      captured = openLedgerSnapshot(`/proc/self/fd/${dirFd}/runs.sqlite`, now, () => {
        const current = openDirectoryNoLinks(dir);
        try { return sameDirectory(parent, fstatSync(current, { bigint: true })); }
        finally { closeSync(current); }
      });
    } finally { closeSync(dirFd); }
    const { db, snapshot } = captured;
    try {
      db.exec("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; BEGIN");
      const schema = db.prepare("PRAGMA user_version").get()?.user_version;
      if (schema !== 1 && schema !== 2) throw new Error();
      const kind = schema === 2 ? "AND kind = 'catalog'" : "";
      const dailyRollupPresent = db.prepare(`SELECT 1 FROM daily_rollup WHERE 1=1 ${kind} LIMIT 1`).get() !== undefined;
      const rows = db.prepare(`SELECT id, task, writer, version, created_at, started_at, deadline, submitted_at,
        json_extract(submitted, '$.status') AS submittedStatus, validation, validated_at, released_at
        FROM runs WHERE typeof(started_at) = 'integer' AND started_at >= created_at
          AND started_at < ? AND started_at <= ? ${kind}
        ORDER BY started_at, created_at, id`).iterate(to, snapshot) as Iterable<Attempt>;
      const cohorts = new Map<string, Cohort>();
      let invalidVersionStartsExcluded = 0;
      for (const row of rows) {
        const inWindow = row.started_at >= from;
        if (typeof row.version !== "string" || !releaseVersion.test(row.version)) {
          if (inWindow) invalidVersionStartsExcluded++;
          continue;
        }
        const stable = taskId.test(row.task);
        let cohort = cohorts.get(row.version);
        if (!cohort) cohorts.set(row.version, cohort = { starts: 0, legacy: 0, tasks: new Map() });
        if (inWindow) {
          cohort.starts++;
          if (!stable) cohort.legacy++;
        }
        if (!stable) continue;
        const attempts = cohort.tasks.get(row.task);
        if (attempts) attempts.push(row);
        else cohort.tasks.set(row.task, [row]);
      }
      for (const [version, cohort] of cohorts) {
        for (const [task, attempts] of cohort.tasks) if (attempts[0].started_at < from) cohort.tasks.delete(task);
        if (cohort.starts === 0) cohorts.delete(version);
      }
      return { snapshot, dailyRollupPresent, invalidVersionStartsExcluded, cohorts };
    } finally { db.close(); }
  } catch {
    throw new RunPilotError("TASK_KPI_LEDGER_UNAVAILABLE");
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

const unassignedToolRefusals = new Set(["CONTEXT_REQUIRED", "CONTEXT_INVALID", "CONTEXT_MISMATCH", "RUN_WAITING_FOR_GENERAL_CALLS"]);

function auditLine(line: string, byRun: Map<string, Evidence>, snapshot: number) {
  const { event, tool, timestamp, version, client_id, args, result, error } = record(JSON.parse(line));
  if (typeof event !== "string") throw new Error();
  if (event !== "mcp.tool_call") return;
  if (typeof tool !== "string") throw new Error();
  if (!catalogTools.has(tool)) return;
  if ((client_id !== null && typeof client_id !== "string") || typeof version !== "string" ||
    typeof timestamp !== "string") throw new Error();
  const at = Date.parse(timestamp);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== timestamp) throw new Error();
  const summary = result === undefined ? undefined : record(result);
  if ((error !== undefined && typeof error !== "string") ||
    (summary ? typeof summary.is_error !== "boolean" || typeof summary.outcome !== "string" : error === undefined)) throw new Error();
  const auditArgs = record(args);
  // A refusal before the handler retains no attempted run ID and cannot be attributed to a task.
  if (result === undefined && typeof error === "string" && unassignedToolRefusals.has(error) && Object.keys(auditArgs).length === 0) return;
  const { run_id } = auditArgs;
  if (typeof run_id !== "string") throw new Error();
  const evidence = byRun.get(run_id);
  if (!evidence) return;
  const row = evidence.attempt;
  if (!client_id || client_id !== row.writer || version !== row.version || at < row.created_at || at > snapshot ||
    (observedAt(row, row.released_at, snapshot) && at > row.released_at)) return;
  evidence.calls++;
  if (error !== undefined || summary?.is_error !== false || summary.outcome !== "success") return;
  if (tool === "start_run" && at >= row.started_at) evidence.start = true;
  if (tool === "finish_run" && observedAt(row, row.submitted_at, snapshot) && at >= row.submitted_at) evidence.finish = true;
}

function captureAudit(filename: string | null): AuditCapture {
  if (filename === null) return { status: "disabled" };
  try {
    const files = [`${filename}.1`, filename];
    const before = files.map(statIfPresent);
    if (!before[1]) return { status: before[0] ? "degraded" : "unavailable" };
    if (before[0] && before[0].dev === before[1].dev && before[0].ino === before[1].ino) return { status: "degraded" };
    const parent = path.dirname(filename);
    if (realpathSync(parent) !== parent) return { status: "degraded" };
    return { status: "available", files, before };
  } catch { return { status: "degraded" }; }
}

function readAudit(capture: AuditCapture, byRun: Map<string, Evidence>, snapshot: number): AuditStatus {
  if (capture.status !== "available") return capture.status;
  const { files, before } = capture;
  try {
    let remaining = MAX_AUDIT_BYTES;
    for (const [index, file] of files.entries()) {
      const stat = before[index];
      if (!stat) continue;
      if (!stat.isFile() || stat.size > remaining) return "degraded";
      remaining -= stat.size;
      const fd = openSync(file, readFlags);
      try {
        if (!sameFile(stat, fstatSync(fd, { bigint: true }))) return "degraded";
        const buf = Buffer.alloc(Number(stat.size));
        let read = 0;
        while (read < buf.length) {
          const bytes = readSync(fd, buf, read, buf.length - read, read);
          if (bytes === 0) return "degraded";
          read += bytes;
        }
        if (buf.length && buf.at(-1) !== 10) return "degraded";
        const lines = new TextDecoder("utf-8", { fatal: true }).decode(buf);
        for (let start = 0; start < lines.length;) {
          const end = lines.indexOf("\n", start);
          auditLine(lines.slice(start, end), byRun, snapshot);
          start = end + 1;
        }
      } finally { closeSync(fd); }
    }
    return files.every((file, i) => sameFile(before[i], statIfPresent(file))) ? "available" : "degraded";
  } catch { return "degraded"; }
}

function ratio(n: number, N: number) { return N ? n / N : null; }

function observedAt(attempt: Attempt, at: number | null, snapshot: number): at is number {
  return at !== null && Number.isSafeInteger(at) && at >= attempt.started_at && at <= snapshot;
}

type CatalogDecision = { kind: "unobserved" | "inconsistent" } | { kind: "accepted" | "rejected"; at: number };

function catalogDecision(attempt: Attempt, snapshot: number): CatalogDecision {
  const { submitted_at, submittedStatus, validation, validated_at } = attempt;
  if (validation === null || (validated_at !== null && Number.isSafeInteger(validated_at) && validated_at > snapshot)) {
    return { kind: "unobserved" };
  }
  if ((validation !== "accepted" && validation !== "rejected") || submittedStatus !== "ok" ||
    !observedAt(attempt, submitted_at, snapshot) || !observedAt(attempt, validated_at, snapshot) || validated_at < submitted_at) {
    return { kind: "inconsistent" };
  }
  return { kind: validation, at: validated_at };
}

function releasedOutcome(last: Attempt, snapshot: number) {
  const decision = catalogDecision(last, snapshot);
  if (decision.kind === "rejected") return "rejected";
  if (decision.kind !== "unobserved") return "unresolved";
  if (!observedAt(last, last.submitted_at, snapshot)) return "releaseOnly";
  if (last.submittedStatus === "failed" || last.submittedStatus === "blocked") return last.submittedStatus;
  return "unresolved";
}

function summarize(version: string, cohort: Cohort, evidence: Map<string, Evidence>, auditStatus: AuditStatus, snapshot: number) {
  const outcomes = { accepted: 0, open: 0, failed: 0, blocked: 0, rejected: 0, unresolved: 0, releaseOnly: 0, deadlineExceeded: 0 };
  const times: number[] = [];
  let started = 0, submitted = 0, observedCalls = 0, observedStarts = 0, observedFinishes = 0;
  let inconsistentDecisionAttempts = 0;
  let provisional = false;
  for (const attempts of cohort.tasks.values()) {
    let acceptedAt = Infinity;
    let open = false, deadlineExceeded = false;
    for (const row of attempts) {
      const audit = evidence.get(row.id)!;
      const submittedAt = observedAt(row, row.submitted_at, snapshot) ? row.submitted_at : null;
      const releasedAt = observedAt(row, row.released_at, snapshot) ? row.released_at : null;
      const decision = catalogDecision(row, snapshot);
      started++;
      submitted += Number(submittedAt !== null);
      observedCalls += audit.calls;
      observedStarts += Number(audit.start);
      observedFinishes += Number(audit.finish);
      open ||= releasedAt === null;
      deadlineExceeded ||= (submittedAt ?? releasedAt ?? snapshot) >= row.deadline;
      if (decision.kind === "inconsistent") inconsistentDecisionAttempts++;
      if (decision.kind === "accepted") acceptedAt = Math.min(acceptedAt, decision.at);
    }
    provisional ||= open;
    if (deadlineExceeded) outcomes.deadlineExceeded++;
    if (Number.isFinite(acceptedAt)) {
      outcomes.accepted++;
      times.push(acceptedAt - attempts[0].started_at);
    } else if (open) outcomes.open++;
    else outcomes[releasedOutcome(attempts[attempts.length - 1], snapshot)]++;
  }
  times.sort((a, b) => a - b);
  const quantile = (p: number) => times[Math.ceil(p * times.length) - 1] ?? null;
  const available = auditStatus === "available";
  return {
    version,
    startCoverage: { n: cohort.starts - cohort.legacy, N: cohort.starts },
    legacyStartsExcluded: cohort.legacy,
    acceptanceCoverage: { n: outcomes.accepted, N: cohort.tasks.size },
    outcomes,
    provisional,
    inconsistentDecisionAttempts,
    acceptedPerStartedTask: ratio(outcomes.accepted, cohort.tasks.size),
    timeToAcceptMs: { n: times.length, p50: quantile(0.50), p95: quantile(0.95) },
    effort: {
      retainedOnly: true,
      observedCalls: available ? observedCalls : null,
      startCoverage: { n: available ? observedStarts : null, N: started },
      finishCoverage: { n: available ? observedFinishes : null, N: submitted },
      observedCallsPerAcceptedTask: available && inconsistentDecisionAttempts === 0 && observedStarts === started && observedFinishes === submitted
        ? ratio(observedCalls, outcomes.accepted) : null,
    },
  };
}

export function taskEfficiency(fromUtc: string, toUtcExclusive: string) {
  const from = utcDay(fromUtc), to = utcDay(toUtcExclusive);
  if (!(to > from && to - from <= 30 * DAY_MS)) throw new RunPilotError("INVALID_TASK_KPI_WINDOW");
  const dir = process.env.MCP_RUN_PILOT_DATA_DIR ?? "";
  const filename = process.env.MCP_RUN_PILOT_SHARED?.toLowerCase() === "true" ? auditLogPath() : path.join(dir, "audit.jsonl");
  const auditCapture = captureAudit(filename);
  const { snapshot, dailyRollupPresent, invalidVersionStartsExcluded, cohorts } = readLedger(dir, from, to, Date.now);
  const evidence = new Map<string, Evidence>();
  for (const { tasks } of cohorts.values()) {
    for (const attempts of tasks.values()) {
      for (const attempt of attempts) evidence.set(attempt.id, { attempt, calls: 0, start: false, finish: false });
    }
  }
  const auditStatus = readAudit(auditCapture, evidence, snapshot);
  return {
    schemaVersion: 1, scope: "catalog", fromUtc, toUtcExclusive, snapshotUtc: new Date(snapshot).toISOString(),
    cohort: "first_retained_start_utc_by_version_and_task", dailyRollupPresent, invalidVersionStartsExcluded, auditStatus,
    warnings: ["retained_detail_only", "cross_release_attempts_separated"],
    byVersion: Array.from(cohorts.keys()).sort().map(version => summarize(version, cohorts.get(version)!, evidence, auditStatus, snapshot)),
  };
}
