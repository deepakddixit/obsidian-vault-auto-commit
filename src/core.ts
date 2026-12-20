// Git logic for Vault Autocommit. No Obsidian imports, so it can be tested with plain Node.
import { execFile } from "child_process";
import { promises as fs } from "fs";
import * as path from "path";

export const AGENT_EDITS_FILE = ".agent-edits";
const LOCK_DIR = "vault-autocommit.lock";
const STATE_FILE = "vault-autocommit-state.json";
const MSG_FILE = "VAULT_AUTOCOMMIT_MSG";
const LOCK_STALE_MS = 15 * 60 * 1000;
const MAX_LISTED_FILES = 50;

// Obsidian started from the Dock gets a minimal PATH; the pre-commit hook needs gitleaks from Homebrew.
const EXTRA_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export type Outcome =
  | "nothing" // no changes, nothing to push
  | "committed" // committed, push off or nothing to push
  | "pushed" // committed and/or pushed, remote up to date
  | "blocked" // pre-commit hook refused (secret or tokens file)
  | "push-failed" // committed locally, push failed
  | "busy" // another run holds the lock
  | "error"; // anything else

export interface RunResult {
  outcome: Outcome;
  at: string; // ISO time of the run
  files: number; // files in the commit
  commit?: string; // short SHA
  coAuthors: string[];
  ahead: number; // local commits not on the remote after the run
  summary: string; // one line for notices
  detail: string; // full output for the "show last result" view
}

export interface State {
  lastSlot?: number; // epoch ms of the last slot handled
  last?: RunResult;
}

interface GitOut {
  code: number;
  stdout: string;
  stderr: string;
}

export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const parts = (base.PATH ?? "").split(":").filter(Boolean);
  for (const p of EXTRA_PATH) if (!parts.includes(p)) parts.push(p);
  return { ...base, PATH: parts.join(":") };
}

function git(repo: string, args: string[], env: NodeJS.ProcessEnv): Promise<GitOut> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd: repo, env, maxBuffer: 16 * 1024 * 1024, timeout: 5 * 60 * 1000 },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---------- schedule ----------

/** Parses "00:00, 03:00, 13:30" into sorted unique minutes-of-day. Invalid entries are dropped. */
export function parseSlots(spec: string): number[] {
  const out = new Set<number>();
  for (const raw of spec.split(/[,\s]+/)) {
    const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(raw.trim());
    if (!m) continue;
    const h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    if (h < 24 && min < 60) out.add(h * 60 + min);
  }
  return [...out].sort((a, b) => a - b);
}

/** The most recent slot at or before `now`, in local time; undefined when there are no slots. */
export function latestSlot(now: Date, slots: number[]): Date | undefined {
  if (slots.length === 0) return undefined;
  for (let dayBack = 0; dayBack <= 1; dayBack++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayBack);
    for (let i = slots.length - 1; i >= 0; i--) {
      const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(slots[i] / 60), slots[i] % 60);
      if (t.getTime() <= now.getTime()) return t;
    }
  }
  return undefined;
}

/** The next slot strictly after `now`. */
export function nextSlot(now: Date, slots: number[]): Date | undefined {
  if (slots.length === 0) return undefined;
  for (let dayFwd = 0; dayFwd <= 1; dayFwd++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayFwd);
    for (const s of slots) {
      const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(s / 60), s % 60);
      if (t.getTime() > now.getTime()) return t;
    }
  }
  return undefined;
}

// ---------- agent co-authors ----------

const IDENTITY = /^[^<>]+ <[^<>\s]+@[^<>\s]+>$/;

/** Each non-comment line of .agent-edits is a co-author identity: "Claude (tpc-havoc) <noreply@anthropic.com>". */
export function parseAgentEdits(text: string): string[] {
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const l = line.trim().replace(/^Co-Authored-By:\s*/i, "");
    if (!l || l.startsWith("#") || !IDENTITY.test(l)) continue;
    seen.add(l.replace(/\s+/g, " "));
  }
  return [...seen];
}

async function readText(p: string): Promise<string> {
  try {
    return await fs.readFile(p, "utf8");
  } catch {
    return "";
  }
}

/** Removes the part of .agent-edits that was read before the commit; keeps lines appended since. */
async function consumeAgentEdits(file: string, consumed: string): Promise<void> {
  if (!consumed) return;
  const now = await readText(file);
  const rest = now.startsWith(consumed) ? now.slice(consumed.length) : now;
  if (rest.trim() === "") await fs.rm(file, { force: true });
  else await fs.writeFile(file, rest, "utf8");
}

// ---------- state ----------

async function gitDir(repo: string, env: NodeJS.ProcessEnv): Promise<string> {
  const r = await git(repo, ["rev-parse", "--absolute-git-dir"], env);
  if (r.code !== 0) throw new Error(`not a git repository: ${repo}\n${r.stderr}`);
  return r.stdout.trim();
}

export async function loadState(repo: string): Promise<State> {
  try {
    const dir = await gitDir(repo, gitEnv());
    return JSON.parse(await fs.readFile(path.join(dir, STATE_FILE), "utf8")) as State;
  } catch {
    return {};
  }
}

export async function saveState(repo: string, state: State): Promise<void> {
  const dir = await gitDir(repo, gitEnv());
  await fs.writeFile(path.join(dir, STATE_FILE), JSON.stringify(state, null, 2), "utf8");
}

// ---------- lock ----------

async function acquireLock(dir: string): Promise<(() => Promise<void>) | undefined> {
  const lock = path.join(dir, LOCK_DIR);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.mkdir(lock);
      return () => fs.rm(lock, { recursive: true, force: true });
    } catch {
      try {
        const st = await fs.stat(lock);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await fs.rm(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      return undefined;
    }
  }
  return undefined;
}

// ---------- run ----------

async function aheadCount(repo: string, env: NodeJS.ProcessEnv): Promise<number> {
  const r = await git(repo, ["rev-list", "--count", "@{upstream}..HEAD"], env);
  return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
}

/** Pulls the file names a blocked pre-commit run reported (gitleaks "File:" lines, path-guard list). */
export function blockedFiles(output: string): string[] {
  const files = new Set<string>();
  let inGuard = false;
  for (const line of stripAnsi(output).split("\n")) {
    const f = /^\s*File:\s+(.+?)\s*$/.exec(line);
    if (f) files.add(f[1]);
    if (/refusing to commit credential notes/.test(line)) {
      inGuard = true;
      continue;
    }
    if (inGuard) {
      if (/^\s{2}\S/.test(line)) files.add(line.trim());
      else inGuard = false;
    }
  }
  return [...files];
}

export interface RunOptions {
  repo: string;
  push: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}

function result(partial: Partial<RunResult> & Pick<RunResult, "outcome" | "summary">, at: Date): RunResult {
  return { at: at.toISOString(), files: 0, coAuthors: [], ahead: 0, detail: "", ...partial };
}

async function pushIfAhead(
  repo: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; pushed: boolean; ahead: number; out: string }> {
  const before = await aheadCount(repo, env);
  if (before === 0) return { ok: true, pushed: false, ahead: 0, out: "" };
  const p = await git(repo, ["push", "--quiet"], env);
  const out = stripAnsi(p.stdout + p.stderr).trim();
  return { ok: p.code === 0, pushed: p.code === 0, ahead: await aheadCount(repo, env), out };
}

/** Commits everything (git add -A) and pushes. Never bypasses hooks. */
export async function runCommit(opts: RunOptions): Promise<RunResult> {
  const now = opts.now ?? new Date();
  const env = gitEnv(opts.env);
  const repo = opts.repo;
  let dir: string;
  try {
    dir = await gitDir(repo, env);
  } catch (e) {
    return result({ outcome: "error", summary: "Vault is not a git repository", detail: String(e) }, now);
  }
  const release = await acquireLock(dir);
  if (!release) return result({ outcome: "busy", summary: "Another vault commit is running" }, now);
  try {
    // Refuse to commit in the middle of a merge, rebase or cherry-pick.
    for (const f of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"]) {
      try {
        await fs.stat(path.join(dir, f));
        return result({ outcome: "error", summary: `Git is mid-operation (${f}); finish it first`, detail: f }, now);
      } catch {
        /* not present */
      }
    }

    const agentFile = path.join(repo, AGENT_EDITS_FILE);
    const agentText = await readText(agentFile);
    const coAuthors = parseAgentEdits(agentText);

    // .agent-edits is bookkeeping, never content: keep it out even if .gitignore misses it.
    // (An :(exclude) pathspec can't be used: git add fails when the excluded file is also gitignored.)
    const add = await git(repo, ["add", "-A"], env);
    if (add.code !== 0) {
      return result({ outcome: "error", summary: "git add failed", detail: stripAnsi(add.stderr) }, now);
    }
    // Unstage it if it slipped in; this is a no-op when it isn't staged or is already ignored.
    await git(repo, ["reset", "--quiet", "--", AGENT_EDITS_FILE], env);
    const staged = await git(repo, ["diff", "--cached", "--name-status", "--no-renames"], env);
    const lines = staged.stdout.split("\n").filter(Boolean);

    if (lines.length === 0) {
      // Nothing new; still push commits left over from a failed push.
      if (!opts.push) return result({ outcome: "nothing", summary: "No changes" }, now);
      const p = await pushIfAhead(repo, env);
      if (!p.ok) return result({ outcome: "push-failed", summary: "Push failed; will retry next run", ahead: p.ahead, detail: p.out }, now);
      return result({ outcome: p.pushed ? "pushed" : "nothing", summary: p.pushed ? "No new changes; pushed earlier commits" : "No changes", ahead: p.ahead }, now);
    }

    const listed = lines.slice(0, MAX_LISTED_FILES).map((l) => {
      const [status, ...rest] = l.split("\t");
      return `${status} ${rest.join("\t")}`;
    });
    if (lines.length > MAX_LISTED_FILES) listed.push(`... and ${lines.length - MAX_LISTED_FILES} more`);
    const subject = `vault: ${formatStamp(now)} (${lines.length} file${lines.length === 1 ? "" : "s"})`;
    const trailers = coAuthors.map((c) => `Co-Authored-By: ${c}`);
    const message = [subject, "", ...listed, ...(trailers.length ? ["", ...trailers] : [])].join("\n") + "\n";
    const msgPath = path.join(dir, MSG_FILE);
    await fs.writeFile(msgPath, message, "utf8");

    const commit = await git(repo, ["commit", "--quiet", "-F", msgPath], env);
    await fs.rm(msgPath, { force: true });
    const commitOut = stripAnsi(commit.stdout + "\n" + commit.stderr).trim();
    if (commit.code !== 0) {
      await git(repo, ["reset", "--quiet"], env); // unstage; working tree untouched
      if (/pre-commit:/.test(commitOut)) {
        const files = blockedFiles(commitOut);
        const where = files.length ? files.join(", ") : "staged changes";
        return result(
          {
            outcome: "blocked",
            summary: `Commit blocked: possible secret in ${where}. Move it to a tokens.md note or replace it, then run "Commit now".`,
            files: lines.length,
            coAuthors,
            detail: commitOut,
          },
          now,
        );
      }
      return result({ outcome: "error", summary: "git commit failed", files: lines.length, coAuthors, detail: commitOut }, now);
    }

    await consumeAgentEdits(agentFile, agentText);
    const sha = (await git(repo, ["rev-parse", "--short", "HEAD"], env)).stdout.trim();
    const base = { files: lines.length, commit: sha, coAuthors };

    if (!opts.push) {
      return result({ ...base, outcome: "committed", summary: `Committed ${sha} (${lines.length} files)`, ahead: await aheadCount(repo, env), detail: message }, now);
    }
    const p = await pushIfAhead(repo, env);
    if (!p.ok) {
      return result({ ...base, outcome: "push-failed", summary: `Committed ${sha}; push failed, will retry next run`, ahead: p.ahead, detail: `${message}\n${p.out}` }, now);
    }
    return result({ ...base, outcome: "pushed", summary: `Committed and pushed ${sha} (${lines.length} files)`, ahead: p.ahead, detail: message }, now);
  } finally {
    await release();
  }
}

/** Pushes any unpushed commits. */
export async function runPush(repo: string, now = new Date()): Promise<RunResult> {
  const env = gitEnv();
  const p = await pushIfAhead(repo, env);
  if (!p.ok) return result({ outcome: "push-failed", summary: "Push failed", ahead: p.ahead, detail: p.out }, now);
  return result({ outcome: p.pushed ? "pushed" : "nothing", summary: p.pushed ? "Pushed" : "Remote is up to date", ahead: p.ahead }, now);
}
