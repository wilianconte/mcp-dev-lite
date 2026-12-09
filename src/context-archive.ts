import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const VERSION = 1;
const MAX_ENTRIES = 1024;
const MAX_FILE_BYTES = 256 * 1024;
const CONTEXT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}(?![\s\S])/;

export function isNamedContextId(id: unknown): id is string {
  return typeof id === "string" && id !== "sem_contexto" && CONTEXT_ID_PATTERN.test(id);
}

type ArchiveEntry = { contextId: string; archivedAtMs: number };
export type ArchiveAction = "archive" | "restore";
type ArchiveRefusal = "running" | "unknown";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortEntries(entries: ArchiveEntry[]): ArchiveEntry[] {
  return entries.sort((a, b) => a.contextId < b.contextId ? -1 : a.contextId > b.contextId ? 1 : 0);
}

function parseEntries(bytes: Buffer): ArchiveEntry[] {
  const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!isRecord(data) || Object.keys(data).length !== 2 || data.version !== VERSION ||
      !Array.isArray(data.archived) || data.archived.length > MAX_ENTRIES) {
    throw new Error("Invalid context archive state");
  }
  const entries = new Map<string, ArchiveEntry>();
  for (const item of data.archived as unknown[]) {
    if (!isRecord(item) || Object.keys(item).length !== 2 || !isNamedContextId(item.contextId) ||
        typeof item.archivedAtMs !== "number" || !Number.isSafeInteger(item.archivedAtMs) ||
        item.archivedAtMs < 0 || item.archivedAtMs > 8_640_000_000_000_000 || entries.has(item.contextId)) {
      throw new Error("Invalid context archive entry");
    }
    entries.set(item.contextId, { contextId: item.contextId, archivedAtMs: item.archivedAtMs });
  }
  return sortEntries([...entries.values()]);
}

export class ContextArchiveStore {
  private directoryIdentity?: { dev: number; ino: number };
  constructor(private readonly dataDir: string) {}

  list(): ArchiveEntry[] {
    return this.withDirectory((directory, file) => {
      // A previous process may have renamed the file without confirming durability.
      fsyncSync(directory);
      return this.readEntries(file);
    });
  }

  private withDirectory<T>(use: (directory: number, file: string) => T): T {
    const directory = openSync(this.dataDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const { dev, ino } = fstatSync(directory);
      if (this.directoryIdentity && (this.directoryIdentity.dev !== dev || this.directoryIdentity.ino !== ino)) {
        throw new Error("Context archive directory changed");
      }
      this.directoryIdentity = { dev, ino };
      // Linux procfs gives Node a directory-relative path anchored to the open descriptor.
      // Never interpret missing procfs, or a transient rename of DATA_DIR, as a missing state file.
      const anchor = path.join("/proc/self/fd", String(directory));
      const pinned = statSync(anchor);
      if (!pinned.isDirectory() || pinned.dev !== dev || pinned.ino !== ino) throw new Error("Context archive directory is not anchored");
      const result = use(directory, path.join(anchor, "context-archives.json"));
      const current = lstatSync(this.dataDir);
      if (!current.isDirectory() || current.dev !== dev || current.ino !== ino) throw new Error("Context archive directory changed");
      return result;
    } finally {
      closeSync(directory);
    }
  }

  private readEntries(file: string): ArchiveEntry[] {
    const state = lstatSync(file, { throwIfNoEntry: false });
    if (!state) return [];
    if (!state.isFile() || state.size > MAX_FILE_BYTES) throw new Error("Invalid context archive file");

    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== state.dev || opened.ino !== state.ino ||
          opened.size > MAX_FILE_BYTES || (opened.mode & 0o7777) !== 0o600) {
        throw new Error("Invalid context archive file");
      }
      const bytes = Buffer.alloc(opened.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = readSync(fd, bytes, length, bytes.length - length, length);
        if (read === 0) break;
        length += read;
      }
      if (length !== opened.size) throw new Error("Context archive file changed while reading");
      return parseEntries(bytes.subarray(0, length));
    } finally {
      closeSync(fd);
    }
  }

  // Keep the monitor admission check and durable update in one event-loop turn.
  update(action: ArchiveAction, contextId: string, checkNewArchive: () => ArchiveRefusal | undefined):
    "changed" | "unchanged" | "capacity" | ArchiveRefusal {
    if (!isNamedContextId(contextId)) throw new Error("Invalid context ID");
    return this.withDirectory((directory, file) => {
      const entries = this.readEntries(file);
      const existing = entries.findIndex(entry => entry.contextId === contextId);
      if ((action === "archive") === (existing !== -1)) {
        // An earlier process may have renamed the file without confirming durability.
        fsyncSync(directory);
        return "unchanged";
      }
      if (action === "archive") {
        const refusal = checkNewArchive();
        if (refusal) return refusal;
        if (entries.length >= MAX_ENTRIES) return "capacity";
        entries.push({ contextId, archivedAtMs: Date.now() });
      } else {
        entries.splice(existing, 1);
      }
      this.commit(sortEntries(entries), directory, file);
      return "changed";
    });
  }

  private commit(entries: ArchiveEntry[], directory: number, file: string): void {
    const temp = `${file}.${randomUUID()}.tmp`;
    const fd = openSync(temp, "wx", 0o600);
    let renamed = false;
    try {
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, JSON.stringify({ version: VERSION, archived: entries }) + "\n");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, file);
      renamed = true;
      fsyncSync(directory);
    } finally {
      if (!renamed) unlinkSync(temp);
    }
  }
}
