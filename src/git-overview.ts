import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

interface ChangedFile {
  path: string;
  index: string;
  worktree: string;
  previous_path?: string;
}

export interface RecentCommitSummary {
  oid: string;
  short_oid: string;
  subject: string;
}

async function listImmediateGitSubdirs(directory: string, maxSuggestions = 15): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    const found: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const candidate = path.join(directory, entry.name);
      if (existsSync(path.join(candidate, ".git"))) {
        found.push(candidate);
        if (found.length >= maxSuggestions) break;
      }
    }
    return found.sort();
  } catch {
    return [];
  }
}

export async function gitOverview(directory: string, limit: number, diffSummary: boolean, recentCommits = 0) {
  const git = async (cwd: string, args: string[]) => {
    const result = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return result.stdout;
  };
  let root: string;
  try {
    root = (await git(directory, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/not a git repository/i.test(msg)) {
      const subdirs = await listImmediateGitSubdirs(directory);
      const hint = subdirs.length > 0
        ? ` Subdiretorios Git encontrados em ${directory}: ${subdirs.join(", ")}. Passe o caminho do repositorio/worktree especifico em path.`
        : "";
      throw new Error(`O diretorio ${directory} nao e um repositorio Git.${hint}`);
    }
    throw err;
  }
  const status = await git(root, ["status", "--porcelain=v2", "--branch", "--renames", "--untracked-files=all", "-z"]);
  let head: string | null = null;
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead_behind: { ahead: number; behind: number } | null = null;
  const files: ChangedFile[] = [];
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  const records = status.split("\0");
  let total = 0;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.startsWith("# branch.oid ")) {
      const oid = record.slice("# branch.oid ".length);
      head = oid === "(initial)" ? null : oid;
    } else if (record.startsWith("# branch.head ")) {
      const name = record.slice("# branch.head ".length);
      branch = name === "(detached)" ? null : name;
    } else if (record.startsWith("# branch.upstream ")) {
      upstream = record.slice("# branch.upstream ".length) || null;
    } else if (record.startsWith("# branch.ab ")) {
      const abMatch = record.match(/^# branch\.ab \+(\d+) -(\d+)$/);
      if (abMatch) {
        ahead_behind = { ahead: Number(abMatch[1]), behind: Number(abMatch[2]) };
      }
    } else if (record.startsWith("? ")) {
      counts.untracked++;
      total++;
      if (files.length < limit) files.push({ path: record.slice(2), index: "?", worktree: "?" });
    } else if (/^[12u] /.test(record)) {
      // v2 uses fixed metadata fields followed by an unquoted path. Renames have a second NUL record.
      const kind = record[0];
      const fields = record.split(" ");
      const [index, worktree] = fields[1];
      const previousPath = kind === "2" ? records[++i] : undefined;
      if (kind === "u") counts.conflicted++;
      else {
        if (index !== ".") counts.staged++;
        if (worktree !== ".") counts.unstaged++;
      }
      total++;
      if (files.length < limit) {
        const firstPathField = kind === "1" ? 8 : kind === "2" ? 9 : 10;
        files.push({ path: fields.slice(firstPathField).join(" "), index, worktree, previous_path: previousPath });
      }
    }
  }

  let diff_summary;
  if (diffSummary) {
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--shortstat"];
    const [staged, unstaged] = await Promise.all([git(root, [...args, "--cached"]), git(root, args)]);
    diff_summary = { staged: staged.trim(), unstaged: unstaged.trim() };
  }

  let recent_commits: RecentCommitSummary[] | undefined;
  if (recentCommits > 0) {
    if (head === null) {
      recent_commits = [];
    } else {
      const logOut = await git(root, ["log", "-n", String(recentCommits), "--format=%H%x09%h%x09%s", "-z"]);
      recent_commits = logOut
        .split("\0")
        .filter(Boolean)
        .map((entry) => {
          const [oid = "", short_oid = "", ...rest] = entry.split("\t");
          return { oid, short_oid, subject: rest.join("\t").trim() };
        });
    }
  }

  return {
    root,
    branch,
    head,
    upstream,
    ahead_behind,
    counts,
    files,
    omitted: total - files.length,
    diff_summary,
    ...(recent_commits !== undefined ? { recent_commits } : {}),
  };
}
