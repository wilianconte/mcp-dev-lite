#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync, readSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadPlanSnapshot, MAX_CATALOG_BYTES, openRunStore, privateRunDirectory, readCatalogBytes, releaseReasonSchema, RunPilotError, snapshotFromCatalogBytes, type RunStore } from "./run-pilot.js";
import { taskEfficiency } from "./task-efficiency.js";

const help = `Controle local do piloto LUISY (MCP_RUN_PILOT_DATA_DIR obrigatório)
  snapshot             (lê o catálogo fixo, sem abrir o banco)
  export-catalog       (bytes da fonte; use só em pipe local autorizado)
  new-request [prazo_segundos:600]  (gera runId e prazo UTC; preserve ambos)
  clients
  reserve RUN_ID TASK_ID BINDING_ID CHAT_URL OAUTH_CLIENT_ID PRAZO_UTC_ISO [--catalog-stdin]
  reserve-executor RUN_ID TASK_ID BINDING_ID CHAT_URL OAUTH_CLIENT_ID PRAZO_UTC_ISO (MCP_EXECUTOR_BRIDGE=true)
  active | status RUN_ID
  delivery RUN_ID confirmed EVENT_ID | delivery RUN_ID ambiguous [EVENT_ID]
  verify RUN_ID | wait RUN_ID [janela_segundos:300]
  release RUN_ID chat_idle_confirmed|operator_reconciled|cancelled
  kpis DE_UTC ATÉ_UTC    (AAAA-MM-DD, fim exclusivo)
  task-kpis DE_UTC ATÉ_UTC (AAAA-MM-DD, fim exclusivo, até 30 dias)
  retention [--apply]   (sem opção é simulação)
wait: 0 aceito, 3 pendente/indeterminado, 4 resultado rejeitado/bloqueado/falhou, 5 relato do executor recebido para revisão; não libera a reserva.`;

function print(value: unknown) { process.stdout.write(JSON.stringify(value, null, 2) + "\n"); }
function bad(): never { throw new RunPilotError("INVALID_COMMAND_OR_ARGUMENTS"); }
function boundedSeconds(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d{1,5}$/.test(raw)) bad();
  const n = Number(raw);
  return n >= 1 && n <= max ? n : bad();
}

function catalogFromStdin() {
  const buffer = Buffer.alloc(MAX_CATALOG_BYTES + 1);
  let length = 0;
  for (;;) {
    if (length === buffer.length) throw new RunPilotError("SNAPSHOT_TOO_LARGE");
    const n = readSync(0, buffer, length, buffer.length - length, null);
    if (!n) break;
    length += n;
  }
  return buffer.subarray(0, length);
}

function listClients(dir: string) {
  try {
    // Projeção local: não retorna segredos do cliente, redirects nem identificadores de tokens.
    const state = JSON.parse(readFileSync(path.join(dir, "oauth-state.json"), "utf8")) as {
      clients: Record<string, { client_name?: string }>;
      accessTokens: Record<string, { clientId: string; expiresAt: number }>;
    };
    const now = Math.floor(Date.now() / 1000);
    const active = new Set(Object.values(state.accessTokens).filter((t) => t.expiresAt > now).map((t) => t.clientId));
    return Object.entries(state.clients).filter(([id]) => active.has(id)).map(([clientId, value]) => ({ clientId, name: value.client_name ?? null }));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new RunPilotError("PILOT_CLIENTS_UNAVAILABLE");
  }
}

function report(store: RunStore, from: string, to: string) {
  const daily = store.kpis(from, to);
  const cohorts = new Map<string, Pick<(typeof daily)[number], "version" | "kind"> & { counts: Record<string, number> }>();
  for (const { day: _day, version, kind, ...counters } of daily) {
    void _day;
    const key = `${version}:${kind}`;
    const cohort = cohorts.get(key) ?? { version, kind, counts: {} };
    for (const [k, v] of Object.entries(counters)) cohort.counts[k] = (cohort.counts[k] ?? 0) + v;
    cohorts.set(key, cohort);
  }
  const ratio = (count: number, total: number) => total ? count / total : null;
  const byVersion = Array.from(cohorts.values(), ({ version, kind, counts: c }) => {
    const catalog = kind === "catalog";
    return { version, kind, counts: c, sampleReady: catalog ? c.runs >= 20 && c.open === 0 : null,
      rates: { deliveredPerRun: ratio(c.delivered, c.runs), ambiguousPerRun: ratio(c.ambiguous, c.runs), startedPerRun: ratio(c.started, c.runs),
        reportedPerStarted: ratio(c.reported, c.started), acceptedPerRun: catalog ? ratio(c.accepted, c.runs) : null,
        rejectedPerVerified: catalog ? ratio(c.rejected, c.accepted + c.rejected) : null, overduePerRun: ratio(c.deadlineExceeded, c.runs) },
      meanMs: { delivery: ratio(c.deliveryMsSum, c.deliverySamples), start: ratio(c.startMsSum, c.startSamples),
        execution: ratio(c.executionMsSum, c.executionSamples), verification: ratio(c.validationMsSum, c.validationSamples),
        endToEndAccepted: ratio(c.endToEndMsSum, c.endToEndSamples) },
    };
  });
  return { schemaVersion: 2, fromUtc: from, toUtcExclusive: to, cohort: "utc_reservation_day_by_version_and_kind", byVersion, daily };
}

async function waitForResult(store: RunStore, id: string, seconds: number) {
  const stop = Date.now() + seconds * 1000;
  let interval = 5000;
  let last = "";
  for (;;) {
    let run = store.status(id);
    const received = run.delivery === "confirmed" && run.result?.status === "ok";
    if (run.kind === "catalog" && received && run.releasedAtMs === null && run.validation === null) run = store.verify(id);
    const progress = JSON.stringify({ runId: run.runId, waiting: run.waiting, delivery: run.delivery, alerts: run.alerts });
    if (progress !== last) { process.stderr.write(progress + "\n"); last = progress; }
    if (run.kind === "executor" && received) { print(run); return 5; }
    if (run.validation === "accepted") { print(run); return 0; }
    if (run.validation === "rejected" || (run.result && run.result.status !== "ok")) { print(run); return 4; }
    const remaining = Math.min(stop, run.deadlineMs) - Date.now();
    if (run.releasedAtMs !== null || remaining <= 0) { print(run); return 3; }
    await sleep(Math.min(interval, remaining));
    interval = Math.min(interval * 2, 30_000);
  }
}

async function main(args: string[]) {
  if (args.length === 0 || args[0] === "--help") { console.log(help); return 0; }
  if (args.length === 1 && args[0] === "snapshot") { print(loadPlanSnapshot()); return 0; }
  if (args.length === 1 && args[0] === "export-catalog") { process.stdout.write(readCatalogBytes()); return 0; }
  if (args[0] === "new-request" && args.length <= 2) {
    print({ runId: randomUUID(), deadlineUtc: new Date(Date.now() + boundedSeconds(args[1], 600, 86_400) * 1000).toISOString() });
    return 0;
  }
  if (args[0] === "task-kpis") {
    if (args.length !== 3) return bad();
    print(taskEfficiency(args[1], args[2]));
    return 0;
  }
  const [command, ...a] = args;
  const sharedPilot = process.env.MCP_RUN_PILOT_SHARED?.toLowerCase() === "true";
  if (sharedPilot && (command === "reserve" || command === "reserve-executor")) {
    throw new RunPilotError("SHARED_RUN_RESERVATIONS_RETIRED");
  }
  const dir = privateRunDirectory(process.env.MCP_RUN_PILOT_DATA_DIR ?? "");
  const oauthDir = sharedPilot ? path.resolve(process.env.MCP_DATA_DIR || "data") : dir;
  if (command === "clients" && a.length === 0) { print(listClients(oauthDir)); return 0; }
  const executorBridge = process.env.MCP_EXECUTOR_BRIDGE === "true";
  const store = openRunStore(path.join(dir, "runs.sqlite"), Date.now, { executorBridge });
  try {
    const fromStdin = command === "reserve" && a.at(-1) === "--catalog-stdin";
    if (fromStdin) a.pop();
    if ((command === "reserve" || command === "reserve-executor") && a.length === 6) {
      const [runId, taskId, bindingId, chatUrl, writer, deadline] = a;
      const deadlineMs = Date.parse(deadline);
      if (!Number.isFinite(deadlineMs) || new Date(deadlineMs).toISOString() !== deadline) bad();
      const input = { runId, taskId, bindingId, chatUrl, writer, deadlineMs };
      const approveWriter = () => {
        if (!listClients(oauthDir).some((c) => c.clientId === writer)) throw new RunPilotError("PILOT_WRITER_NOT_APPROVED");
      };
      if (command === "reserve-executor") print(store.reserveExecutor(input, approveWriter));
      else {
        const bytes = fromStdin ? catalogFromStdin() : undefined;
        print(store.reserve(input, () => {
          approveWriter();
          return bytes ? snapshotFromCatalogBytes(bytes) : loadPlanSnapshot();
        }));
      }
    } else if (command === "active" && a.length === 0) print(store.active());
    else if (command === "status" && a.length === 1) print(store.status(a[0]));
    else if (command === "delivery" && ((a[1] === "confirmed" && a.length === 3) || (a[1] === "ambiguous" && [2,3].includes(a.length)))) {
      print(store.recordDelivery(a[0], a[1] as "confirmed" | "ambiguous", a[2] ?? null));
    } else if (command === "verify" && a.length === 1) {
      const run = store.verify(a[0]); print(run); return run.validation === "accepted" ? 0 : 4;
    } else if (command === "wait" && (a.length === 1 || a.length === 2)) return await waitForResult(store, a[0], boundedSeconds(a[1], 300, 3600));
    else if (command === "release" && a.length === 2) print(store.release(a[0], releaseReasonSchema.parse(a[1])));
    else if (command === "kpis" && a.length === 2) print(report(store, a[0], a[1]));
    else if (command === "retention" && (a.length === 0 || (a.length === 1 && a[0] === "--apply"))) print(store.retention(a[0] === "--apply"));
    else return bad();
    return 0;
  } finally { store.close(); }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  const io = (e as NodeJS.ErrnoException).code;
  console.error(e instanceof RunPilotError ? e.message : (typeof io === "string" && /^[A-Z0-9_]+$/.test(io) ? io : "RUN_PILOT_INVALID_INPUT_OR_STORAGE_ERROR"));
  process.exitCode = 2;
}
