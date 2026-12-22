import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkoutSlot, copyEvidence, releasePool, releaseSlot } from "../lib/pool.ts";

function fixture(t: TestContext) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "ralph-pool-")));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, ".gitignore"), ".ralph/\ncache/\n");
  git("add", ".gitignore");
  git("commit", "-qm", "start");
  const root = join(repo, ".ralph", "worktrees", randomUUID());
  const slot = join(root, "0");
  const checkout = () => checkoutSlot(repo, repo, slot, git("rev-parse", "HEAD"), [], ["cache/proof"]);
  return { repo, root, slot, git, checkout };
}

test("a reused detached slot keeps its cache but cannot return old proof", async t => {
  const { repo, root, slot, git, checkout } = fixture(t);
  await checkout();
  mkdirSync(join(slot, "cache"));
  writeFileSync(join(slot, "cache/deps"), "built");
  writeFileSync(join(slot, "cache/proof"), "first");
  await copyEvidence(slot, repo, ["cache/proof"]);
  writeFileSync(join(slot, "untracked"), "discard");
  await checkout();
  assert.equal(readFileSync(join(slot, "cache/deps"), "utf8"), "built");
  assert.ok(!existsSync(join(slot, "untracked")));
  await assert.rejects(copyEvidence(slot, repo, ["cache/proof"]), { code: "ENOENT" });
  assert.equal(readFileSync(join(repo, "cache/proof"), "utf8"), "first");
  symlinkSync(join(repo, "cache/proof"), join(slot, "cache/proof"));
  await assert.rejects(copyEvidence(slot, repo, ["cache/proof"]), /Unsafe/);
  await releasePool(repo, root);
  await releasePool(repo, root);
  assert.ok(!git("worktree", "list", "--porcelain").includes(slot));
  assert.equal(readFileSync(join(repo, "cache/proof"), "utf8"), "first");
});

test("legacy release resumes after Git unregisters and an indexer recreates files", async t => {
  const { repo, root, git } = fixture(t);
  const wave = join(root, "..", "batch-1-1-ahead-abcdef");
  const cwd = join(wave, "0");
  git("worktree", "add", "--detach", "-q", cwd);
  git("worktree", "remove", cwd);
  mkdirSync(join(cwd, ".codegraph"), { recursive: true });
  writeFileSync(join(cwd, ".codegraph/index"), "late");
  writeFileSync(join(wave, "index"), "candidate");
  await releaseSlot(repo, cwd);
  await releaseSlot(repo, cwd);
  assert.ok(!existsSync(cwd));
  assert.equal(readFileSync(join(wave, "index"), "utf8"), "candidate");
});

test("pool checkout and release refuse foreign slots and redirected parents", async t => {
  const { repo, root, slot, checkout } = fixture(t);
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, "keep"), "private");
  await assert.rejects(checkout(), /Unowned/);
  await assert.rejects(releasePool(repo, root), /Unowned/);
  assert.ok(existsSync(join(slot, "keep")));
  const other = join(root, "..", randomUUID());
  symlinkSync(root, other);
  await assert.rejects(releasePool(repo, other), /Unsafe/);
  await assert.rejects(releasePool(repo, repo), /Unknown/);
  assert.ok(existsSync(join(slot, "keep")));
});

test("a slot reused after a submodule repin reads the new dependency", async t => {
  const { repo, root, slot, checkout, git } = fixture(t);
  const source = join(repo, ".ralph", "source");
  git("clone", "-q", repo, source);
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "dep");
  git("commit", "-qm", "first dependency");
  await checkout();
  writeFileSync(join(slot, "dep/local-build"), "dirty");
  await checkout();
  assert.ok(!existsSync(join(slot, "dep/local-build")));
  writeFileSync(join(repo, "dep/version"), "next");
  git("-C", "dep", "add", "version");
  git("-C", "dep", "commit", "-qm", "next dependency");
  git("commit", "-qam", "repin");
  await checkout();
  assert.equal(readFileSync(join(slot, "dep/version"), "utf8"), "next");
  await releasePool(repo, root);
});
