// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readlinkSync,
  realpathSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runShell } from "../lib/exec.ts";
import {
  commitAll,
  fingerprint,
  groupPaths,
  headSha,
  IGNORED_CHANGED_MAX,
  IGNORED_LIST_MAX,
  ignoredChanges,
  ralphBase,
  resetToHead,
  status,
  uncommitTo,
  useWorktree,
} from "../lib/git.ts";

// Keep repositories and their sibling worktrees under one real path, including on macOS.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ralph-git-test-")));
after(() => rmSync(scratch, { recursive: true, force: true }));

const repo = () => {
  const dir = mkdtempSync(join(scratch, "repo-"));
  execFileSync("git", ["init", "--quiet", dir]);
  writeFileSync(join(dir, ".gitignore"), ".investigations/\ntarget/\n.ralph/\n*.log\n");
  return dir;
};

const gitIn = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });

const branchOf = (dir: string) =>
  execFileSync("git", ["symbolic-ref", "HEAD"], { cwd: dir, encoding: "utf8" }).trim().replace(/^refs\/heads\//, "");

const write = (dir: string, path: string, mtime?: Date) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), "x");
  if (mtime) utimesSync(join(dir, path), mtime, mtime);
};

test("ignoredChanges lists the ignored files changed since a time, not older ones or the run's state", async () => {
  const dir = repo();
  const before = new Date(Date.now() - 3_600_000);
  write(dir, ".investigations/old/report.md", before);
  const since = Date.now() - 60_000;
  write(dir, ".investigations/test-audit/budget/SUMMARY.md");
  write(dir, ".investigations/docker/README.md");
  write(dir, "gate.log");
  write(dir, ".ralph/spec.backlog.json");
  write(dir, "tracked-but-new.md");

  assert.deepEqual(await ignoredChanges(dir, since), [
    "- .investigations/docker/README.md",
    "- .investigations/test-audit/budget/SUMMARY.md",
    "- gate.log",
  ]);
});

test("ignoredChanges sums up an ignored folder with more changed files than it lists", async () => {
  const dir = repo();
  const since = Date.now() - 60_000;
  for (let index = 0; index <= IGNORED_CHANGED_MAX; index++) write(dir, `target/debug/deps/f${index}.o`);
  write(dir, ".investigations/records.md");

  assert.deepEqual(await ignoredChanges(dir, since), [
    "- .investigations/records.md",
    `- target/ (more than ${IGNORED_CHANGED_MAX} changed files, not listed)`,
  ]);
});

test("groupPaths keeps short lists and groups long ones by the deepest folders that fit", () => {
  assert.deepEqual(groupPaths(["a/x.md", "a/y.md"]), ["- a/x.md", "- a/y.md"]);
  const lanes = ["default", "gpu"].flatMap((lane) =>
    Array.from({ length: 60 }, (_, index) => `.inv/budget/${lane}/p${index}.xml`),
  );
  assert.deepEqual(groupPaths([".inv/docker/README.md", ...lanes, ".inv/tools/sum.mjs"]), [
    "- .inv/docker/README.md",
    "- .inv/budget/default/ (60 changed files)",
    "- .inv/budget/gpu/ (60 changed files)",
    "- .inv/tools/sum.mjs",
  ]);
  const flat = Array.from({ length: IGNORED_LIST_MAX + 1 }, (_, index) => `out/f${index}`);
  assert.deepEqual(groupPaths(flat), [`- out/ (${IGNORED_LIST_MAX + 1} changed files)`]);
});

test("ignoredChanges is empty when nothing ignored changed", async () => {
  const dir = repo();
  write(dir, ".investigations/old.md", new Date(Date.now() - 3_600_000));
  assert.deepEqual(await ignoredChanges(dir, Date.now() - 60_000), []);
});

const committed = () => {
  const dir = repo();
  const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "init");
  return { dir, run };
};

test("useWorktree takes a clean linked worktree on a branch, and its HEAD as the base", async () => {
  const { dir, run } = committed();
  const path = join(dir, "..", `${dir.split("/").pop()}-wt`);
  run("worktree", "add", "--quiet", "-b", "feat/x", path);
  const head = run("rev-parse", "HEAD");
  assert.deepEqual(await useWorktree({ repo: dir, path }), { path, branch: "feat/x", baseSha: head });

  writeFileSync(join(path, "new.txt"), "x");
  await assert.rejects(useWorktree({ repo: dir, path }), /uncommitted changes/);
});

test("useWorktree refuses the main checkout, a detached HEAD and another repository", async () => {
  const { dir, run } = committed();
  await assert.rejects(useWorktree({ repo: dir, path: dir }), /main checkout/);
  const detached = join(dir, "..", `${dir.split("/").pop()}-detached`);
  run("worktree", "add", "--quiet", "--detach", detached);
  await assert.rejects(useWorktree({ repo: dir, path: detached }), /detached HEAD/);
  const other = committed();
  await assert.rejects(useWorktree({ repo: other.dir, path: detached }), /not a worktree of/);
  await assert.rejects(useWorktree({ repo: dir, path: join(dir, "missing") }), /does not exist/);
});


test("fingerprint sees a change to any untracked file, however long the file list", async () => {
  const dir = repo();
  gitIn(dir, "add", ".gitignore");
  gitIn(dir, "commit", "--quiet", "-m", "base");
  // Over 8000 characters of paths: the first file sorts first, where a cut output would drop it.
  for (let index = 0; index < 400; index++) write(dir, `untracked/${String(index).padStart(3, "0")}-${"n".repeat(20)}.txt`);
  const before = await fingerprint(dir);
  writeFileSync(join(dir, `untracked/000-${"n".repeat(20)}.txt`), "changed");
  assert.notEqual(await fingerprint(dir), before);
});

test("an agent's commits become staged changes, and a reset to the cycle's start drops them", async () => {
  const dir = repo();
  gitIn(dir, "add", ".gitignore");
  gitIn(dir, "commit", "--quiet", "-m", "base");
  const start = await headSha(dir);
  write(dir, "work.txt");
  gitIn(dir, "add", "work.txt");
  gitIn(dir, "commit", "--quiet", "-m", "agent");

  await uncommitTo(dir, branchOf(dir), start);
  assert.equal(await headSha(dir), start);
  assert.match(await status(dir), /work\.txt/);
  await uncommitTo(dir, branchOf(dir), start); // nothing moved: no change

  gitIn(dir, "commit", "--quiet", "-m", "agent again");
  const branch = branchOf(dir);
  gitIn(dir, "switch", "--quiet", "-c", "elsewhere");
  await assert.rejects(resetToHead(dir, branch, start), /on elsewhere, not the run's branch/);
  // A tag named like the branch must not make another branch pass for it.
  gitIn(dir, "switch", "--quiet", "-c", `heads/${branch}`);
  gitIn(dir, "switch", "--quiet", branch);
  gitIn(dir, "tag", branch);
  gitIn(dir, "switch", "--quiet", `heads/${branch}`);
  await assert.rejects(resetToHead(dir, branch, start), /not the run's branch/);
  gitIn(dir, "switch", "--quiet", branch);
  await resetToHead(dir, branchOf(dir), start);
  assert.equal(await headSha(dir), start);
  assert.equal(await status(dir), "");
  assert.equal(await commitAll(dir, branchOf(dir), "nothing"), start);
});

test("login-shell gates use the installed mbx Cargo shim and otherwise keep the profile default", async t => {
  const home = mkdtempSync(join(scratch, "home-"));
  const original = process.env.HOME;
  t.after(() => { if (original === undefined) delete process.env.HOME; else process.env.HOME = original; });
  process.env.HOME = home;
  const shim = join(home, ".local/share/mbx/bin");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(home, ".bash_profile"), 'export PATH="$HOME:$PATH"\n');
  writeFileSync(join(home, "cargo"), "#!/bin/sh\necho default\n", { mode: 0o755 });
  assert.equal((await runShell("cargo", { cwd: home })).stdout.trim(), "default");
  writeFileSync(join(shim, "cargo"), "#!/bin/sh\necho cached\n", { mode: 0o755 });
  assert.equal((await runShell("cargo", { cwd: home })).stdout.trim(), "cached");
});

test("a timed-out command also ends what it started in the background", async () => {
  const result = await runShell("sleep 5 & wait", { cwd: tmpdir(), timeoutMs: 200 });
  assert.equal(result.timedOut, true);
  assert.ok(result.ms < 2000, `took ${result.ms} ms`);
});

test("a timed-out command leaves nothing behind that ignores SIGTERM and writes later", async () => {
  const marker = join(scratch, "late");
  await runShell(`(trap '' TERM; sleep 0.5; touch late) >/dev/null 2>&1 & wait`, { cwd: scratch, timeoutMs: 200 });
  await new Promise((done) => setTimeout(done, 900));
  assert.equal(existsSync(marker), false);
});

test("ralphBase finds where ralph's commits for a spec began, past commits that are not its own", async () => {
  const dir = repo();
  gitIn(dir, "add", ".gitignore");
  gitIn(dir, "commit", "--quiet", "-m", "base");
  assert.equal(await ralphBase(dir, "s"), undefined);
  const base = await headSha(dir);
  for (const [file, message] of [["a", "ralph(s): a Add a"], ["x", "someone else"], ["b", "ralph(s): b Add b"], ["c", "ralph(other): c"]]) {
    write(dir, file);
    gitIn(dir, "add", file);
    gitIn(dir, "commit", "--quiet", "-m", message);
  }
  assert.equal(await ralphBase(dir, "s"), base);

  const sha256 = mkdtempSync(join(scratch, "sha256-"));
  execFileSync("git", ["init", "--quiet", "--object-format=sha256", sha256]);
  write(sha256, "a");
  gitIn(sha256, "add", "a");
  gitIn(sha256, "commit", "--quiet", "-m", "base");
  const base256 = await headSha(sha256);
  write(sha256, "b");
  gitIn(sha256, "add", "b");
  gitIn(sha256, "commit", "--quiet", "-m", "ralph(s): b Add b");
  assert.equal(await ralphBase(sha256, "s"), base256);
});
