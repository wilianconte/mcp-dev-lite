import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { MCP_SERVER_VERSION } from "./version.js";

// Ordem de publicacao anterior: a primeira entrada e a baseline do painel.
// 1.5.5 foi candidata local; a versao atual e incluida via MCP_SERVER_VERSION.
export const releasePeriods = new Map([
  ["1.5.17", "06/dez–09/dez"],
  ["1.5.16", "06/dez"],
  ["1.5.15", "06/dez"],
  ["1.5.14", "03/dez–05/dez"],
  ["1.5.13", "03/dez"],
  ["1.5.12", "03/dez"],
  ["1.5.11", "02/dez–03/dez"],
  ["1.5.10", "30/nov–02/dez"],
  ["1.5.9", "30/nov"],
  ["1.5.8", "30/nov"],
  ["1.5.7", "29/nov–30/nov"],
  ["1.5.6", "29/nov"],
  ["1.5.4", "26/nov–27/nov"],
  ["1.5.3", "25/nov–26/nov"],
  ["1.5.2", "22/nov–25/nov"],
  ["1.5.1", "20/nov–22/nov"],
  ["1.5.0", "16/nov–20/nov"],
  ["1.4.9", "13/nov–16/nov"],
  ["1.4.8", "12/nov–13/nov"],
  ["1.4.7", "11/nov–12/nov"],
  ["1.4.6", "08/nov–10/nov"],
  ["1.4.5", "06/nov–08/nov"],
  ["1.4.4", "25/out–06/nov"],
  ["1.4.3", "20/out–25/out"],
]);
export const previousVersion = Array.from(releasePeriods.keys())[0];

export function expiredAuditVersions(retain: number): Set<string> {
  if (!Number.isSafeInteger(retain) || retain < 2) {
    throw new Error("A retencao exige um inteiro >= 2 para conservar a versao atual e a baseline.");
  }
  return new Set([MCP_SERVER_VERSION, ...releasePeriods.keys(), "pre-1.4.3"].slice(retain));
}

export function inferAuditVersion(raw: unknown, tsMs: number): string {
  if (typeof raw === "string" && raw.trim()) return raw.trim().replace(/^v/i, "");
  if (tsMs >= Date.UTC(2026, 10, 6, 16, 32, 54)) return "1.4.5";
  if (tsMs >= Date.UTC(2026, 9, 25, 16, 59, 55)) return "1.4.4";
  if (tsMs >= Date.UTC(2026, 9, 20, 9, 57)) return "1.4.3";
  return "pre-1.4.3";
}

export const configuredExpiredVersions = process.env.MCP_AUDIT_RETAIN_VERSIONS
  ? expiredAuditVersions(Number(process.env.MCP_AUDIT_RETAIN_VERSIONS))
  : new Set<string>();

function isExpired(line: Buffer, expired: Set<string>): boolean {
  try {
    const event = JSON.parse(line.toString("utf8"));
    if (event?.event !== "mcp.tool_call" || typeof event.tool !== "string") return false;
    const timestamp = Date.parse(event.timestamp);
    if (!Number.isFinite(timestamp)) return false;
    // A auditoria legada sem versao terminou em 06/nov. Preserve dados novos
    // sem identificacao, inclusive se forem de uma versao posterior em rollback.
    if (event.version == null) {
      if (timestamp >= Date.UTC(2026, 10, 7)) return false;
    } else if (typeof event.version !== "string" || !event.version.trim()) return false;
    return expired.has(inferAuditVersion(event.version, timestamp));
  } catch {
    return false;
  }
}

// apply e usado somente no startup da instancia unica, antes do primeiro writer.
// A simulacao fora do servidor e somente leitura.
export async function compactAuditFiles(target: string, expired: Set<string>, apply: boolean) {
  const reports = [];
  for (const file of [target + ".1", target]) {
    let input: Buffer;
    try {
      input = await readFile(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    let removed = 0;
    let removedBytes = 0;
    const retained: Buffer[] = [];
    let keepFrom = 0;
    for (let start = 0; start < input.length;) {
      const newline = input.indexOf(10, start);
      const end = newline < 0 ? input.length : newline + 1;
      if (isExpired(input.subarray(start, end), expired)) {
        if (apply && keepFrom < start) retained.push(input.subarray(keepFrom, start));
        keepFrom = end;
        removed++;
        removedBytes += end - start;
      }
      start = end;
    }
    if (apply && removed > 0) {
      retained.push(input.subarray(keepFrom));
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temp, Buffer.concat(retained), { flag: "wx", mode: 0o600, flush: true });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    }
    reports.push({ file, removed, removedBytes });
  }
  return reports;
}
