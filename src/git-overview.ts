import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

interface ChangedFile {
  path: string;
  index: string;
  worktree: string;
  previous_path?: string;
}

export async function gitOverview(directory: string, limit: number, diffSummary: boolean) {
  const git = async (cwd: string, args: string[]) => {
    const result = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return result.stdout;
  };
  const root = (await git(directory, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  const status = await git(root, ["status", "--porcelain=v2", "--branch", "--renames", "--untracked-files=all", "-z"]);
  let head: string | null = null;
  let branch: string | null = null;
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
  return { root, branch, head, counts, files, omitted: total - files.length, diff_summary };
}
