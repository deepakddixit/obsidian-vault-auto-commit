// Unit + integration tests for the Vault Autocommit core.
// Integration tests build a throwaway vault repo with a local bare remote; they never touch a real remote.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, renameSync, copyFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const core = require("../dist/core.cjs");

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push([name, "PASS"]);
  } catch (e) {
    results.push([name, `FAIL: ${e && e.message ? e.message : e}`]);
  }
}

// ---------- unit ----------
await test("parseSlots", () => {
  assert.deepEqual(core.parseSlots("00:00, 03:00,21:00"), [0, 180, 1260]);
  assert.deepEqual(core.parseSlots("9, 13:30 13:30 25:00 bad 12:60"), [540, 810]);
  assert.deepEqual(core.parseSlots(""), []);
});

await test("latestSlot / nextSlot same day", () => {
  const slots = core.parseSlots("00:00,03:00,06:00,09:00,12:00,15:00,18:00,21:00");
  const now = new Date(2026, 11, 20, 13, 5);
  assert.equal(core.latestSlot(now, slots).getTime(), new Date(2026, 11, 20, 12, 0).getTime());
  assert.equal(core.nextSlot(now, slots).getTime(), new Date(2026, 11, 20, 15, 0).getTime());
  const exact = new Date(2026, 11, 20, 15, 0);
  assert.equal(core.latestSlot(exact, slots).getTime(), exact.getTime());
  assert.equal(core.nextSlot(exact, slots).getTime(), new Date(2026, 11, 20, 18, 0).getTime());
});

await test("latestSlot / nextSlot across midnight", () => {
  const slots = core.parseSlots("09:00, 22:00");
  const early = new Date(2026, 11, 21, 1, 0);
  assert.equal(core.latestSlot(early, slots).getTime(), new Date(2026, 11, 20, 22, 0).getTime());
  const late = new Date(2026, 11, 31, 23, 0);
  assert.equal(core.nextSlot(late, slots).getTime(), new Date(2027, 0, 1, 9, 0).getTime());
  assert.equal(core.latestSlot(early, []), undefined);
});

await test("parseAgentEdits", () => {
  const text = [
    "# comment",
    "Claude (tpc-havoc) <noreply@anthropic.com>",
    "Co-Authored-By: Codex (perf-loop) <noreply@openai.com>",
    "Claude  (tpc-havoc)  <noreply@anthropic.com>",
    "not an identity",
    "",
  ].join("\n");
  assert.deepEqual(core.parseAgentEdits(text), [
    "Claude (tpc-havoc) <noreply@anthropic.com>",
    "Codex (perf-loop) <noreply@openai.com>",
  ]);
});

await test("blockedFiles", () => {
  const gl = "\x1b[33mFinding:\x1b[0m export X=REDACTED\nSecret: REDACTED\nRuleID: github-pat\nFile:        notes/a b.md\nLine: 2\n";
  assert.deepEqual(core.blockedFiles(gl), ["notes/a b.md"]);
  const guard = "pre-commit: refusing to commit credential notes (tokens/ or tokens.md):\n  zz/tokens.md\n  a/tokens/x.md\nUnstage them: git restore --staged <file>\n";
  assert.deepEqual(core.blockedFiles(guard), ["zz/tokens.md", "a/tokens/x.md"]);
});

// ---------- integration ----------
// A throwaway vault repo with a local bare remote, the example pre-commit hook and gitleaks config.
// Needs git and gitleaks (brew install gitleaks). Never touches a real remote.
const ROOT = process.env.VAC_TEST_DIR ?? mkdtempSync(join(tmpdir(), "vault-autocommit-test-"));
const DOCK_ENV = { ...process.env, PATH: "/usr/bin:/bin" }; // what a Dock-launched app gets

rmSync(ROOT, { recursive: true, force: true });
mkdirSync(ROOT, { recursive: true });
const bare = join(ROOT, "remote.git");
const work = join(ROOT, "work");
const sh = (args, cwd = work) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
sh(["init", "-q", "--bare", "-b", "main", bare], ROOT);
sh(["init", "-q", "-b", "main", work], ROOT);
sh(["config", "user.name", "Vault Test"]);
sh(["config", "user.email", "vault-test@local"]);
mkdirSync(join(work, ".githooks"));
copyFileSync(join(HERE, "..", "examples", "pre-commit"), join(work, ".githooks", "pre-commit"));
chmodSync(join(work, ".githooks", "pre-commit"), 0o755);
copyFileSync(join(HERE, "..", "examples", "gitleaks.toml"), join(work, ".gitleaks.toml"));
writeFileSync(join(work, ".gitignore"), "[Tt][Oo][Kk][Ee][Nn][Ss]/\n[Tt][Oo][Kk][Ee][Nn][Ss].md\n.agent-edits\n");
writeFileSync(join(work, "welcome.md"), "# Test vault\n");
sh(["add", "-A"]);
sh(["commit", "-q", "-m", "init"]);
sh(["config", "core.hooksPath", ".githooks"]);
sh(["remote", "add", "origin", bare]);
sh(["push", "-q", "-u", "origin", "main"]);
assert.ok(!sh(["remote", "get-url", "origin"]).includes("://"), "test remote must be local");

const run = (opts = {}) => core.runCommit({ repo: work, push: true, env: DOCK_ENV, ...opts });
const head = () => sh(["rev-parse", "HEAD"]);
const remoteHead = () => sh(["rev-parse", "main"], bare);

await test("no changes -> nothing", async () => {
  const r = await run();
  assert.equal(r.outcome, "nothing", r.summary);
});

await test("change + agent edits -> commit with trailers, pushed, .agent-edits removed", async () => {
  writeFileSync(join(work, "test-note.md"), "hello\n");
  writeFileSync(
    join(work, ".agent-edits"),
    "Claude (tpc-havoc) <noreply@anthropic.com>\nCodex (perf-loop) <noreply@openai.com>\nClaude (tpc-havoc) <noreply@anthropic.com>\n",
  );
  const before = head();
  const r = await run();
  assert.equal(r.outcome, "pushed", `${r.summary}\n${r.detail}`);
  assert.notEqual(head(), before);
  assert.equal(remoteHead(), head(), "bare remote has the commit");
  const msg = sh(["log", "-1", "--format=%B"]);
  assert.match(msg, /^vault: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(1 file\)/);
  assert.match(msg, /A test-note\.md/);
  const trailers = msg.split("\n").filter((l) => l.startsWith("Co-Authored-By:"));
  assert.deepEqual(trailers, [
    "Co-Authored-By: Claude (tpc-havoc) <noreply@anthropic.com>",
    "Co-Authored-By: Codex (perf-loop) <noreply@openai.com>",
  ]);
  assert.ok(!existsSync(join(work, ".agent-edits")), ".agent-edits removed");
  assert.equal(sh(["status", "--porcelain"]), "", "clean tree (.agent-edits ignored or removed)");
});

await test("lines appended to .agent-edits during a commit survive", async () => {
  // Simulate an agent appending between the read and the commit: a pre-commit wrapper appends a line.
  const hooks = join(work, ".githooks");
  const hookPath = join(hooks, "pre-commit");
  const orig = readFileSync(hookPath, "utf8");
  const wrapped = orig.replace(
    "#!/bin/sh\n",
    '#!/bin/sh\necho "Claude (late) <noreply@anthropic.com>" >> "$(git rev-parse --show-toplevel)/.agent-edits"\n',
  );
  writeFileSync(hookPath, wrapped);
  try {
    writeFileSync(join(work, "test-note.md"), "hello again\n");
    writeFileSync(join(work, ".agent-edits"), "Claude (early) <noreply@anthropic.com>\n");
    const r = await run();
    // The hook file itself is modified, so it is part of the commit; restore below.
    assert.ok(["pushed", "committed"].includes(r.outcome), `${r.summary}\n${r.detail}`);
    const msg = sh(["log", "-1", "--format=%B"]);
    assert.match(msg, /Co-Authored-By: Claude \(early\)/);
    assert.doesNotMatch(msg, /Claude \(late\)/);
    assert.equal(readFileSync(join(work, ".agent-edits"), "utf8"), "Claude (late) <noreply@anthropic.com>\n");
  } finally {
    writeFileSync(hookPath, orig);
    rmSync(join(work, ".agent-edits"), { force: true });
    const r2 = await run();
    assert.ok(["pushed", "committed"].includes(r2.outcome), `restore: ${r2.summary}`);
  }
});

await test(".agent-edits never committed when .gitignore misses it", async () => {
  const gi = join(work, ".gitignore");
  const orig = readFileSync(gi, "utf8");
  writeFileSync(gi, orig.replace(".agent-edits\n", ""));
  try {
    writeFileSync(join(work, "unignored.md"), "x\n");
    writeFileSync(join(work, ".agent-edits"), "Claude (u) <noreply@anthropic.com>\n");
    const r = await run();
    assert.ok(["pushed", "committed"].includes(r.outcome), `${r.summary}\n${r.detail}`);
    const files = sh(["show", "--name-only", "--format=", "HEAD"]).split("\n");
    assert.ok(!files.includes(".agent-edits"), `committed files: ${files}`);
    assert.match(sh(["log", "-1", "--format=%B"]), /Co-Authored-By: Claude \(u\)/);
  } finally {
    writeFileSync(gi, orig);
    rmSync(join(work, ".agent-edits"), { force: true });
    rmSync(join(work, "unignored.md"), { force: true });
    await run();
  }
});

await test("fake GitHub token -> blocked, file named, tree untouched, nothing staged", async () => {
  const tok = "ghp_" + randomBytes(27).toString("base64").replace(/[^A-Za-z0-9]/g, "").padEnd(36, "a").slice(0, 36);
  const content = `note\nexport GITHUB_TOKEN=${tok}\n`;
  writeFileSync(join(work, "leaky note.md"), content);
  const before = head();
  const r = await run();
  try {
    assert.equal(r.outcome, "blocked", `${r.summary}\n${r.detail}`);
    assert.match(r.summary, /leaky note\.md/, r.summary);
    assert.ok(!r.detail.includes(tok), "secret not echoed");
    assert.equal(head(), before, "no commit");
    assert.equal(sh(["diff", "--cached", "--name-only"]), "", "nothing staged");
    assert.equal(readFileSync(join(work, "leaky note.md"), "utf8"), content, "working tree untouched");
  } finally {
    rmSync(join(work, "leaky note.md"));
  }
});

await test("force-added tokens.md -> blocked", async () => {
  mkdirSync(join(work, "zz"), { recursive: true });
  writeFileSync(join(work, "zz/tokens.md"), "x\n");
  writeFileSync(join(work, "other.md"), "fine\n");
  sh(["add", "-f", "zz/tokens.md"]);
  const before = head();
  const r = await run();
  try {
    assert.equal(r.outcome, "blocked", `${r.summary}\n${r.detail}`);
    assert.match(r.summary, /zz\/tokens\.md/, r.summary);
    assert.equal(head(), before);
  } finally {
    sh(["reset", "-q"]);
    rmSync(join(work, "zz"), { recursive: true, force: true });
    rmSync(join(work, "other.md"), { force: true });
  }
});

await test("push failure -> push-failed ahead=1, next run pushes", async () => {
  const moved = bare + ".away";
  renameSync(bare, moved);
  try {
    writeFileSync(join(work, "offline.md"), "written offline\n");
    const r = await run();
    assert.equal(r.outcome, "push-failed", `${r.summary}\n${r.detail}`);
    assert.equal(r.ahead, 1);
  } finally {
    renameSync(moved, bare);
  }
  const r2 = await run();
  assert.equal(r2.outcome, "pushed", `${r2.summary}\n${r2.detail}`);
  assert.equal(r2.ahead, 0);
  assert.equal(remoteHead(), head());
});

await test("busy lock -> busy", async () => {
  const lock = join(work, ".git", "vault-autocommit.lock");
  mkdirSync(lock);
  try {
    const r = await run();
    assert.equal(r.outcome, "busy");
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
});

let failed = 0;
for (const [name, status] of results) {
  if (status !== "PASS") failed++;
  console.log(`${status === "PASS" ? "PASS" : "FAIL"}  ${name}${status === "PASS" ? "" : "\n      " + status.slice(6)}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
