// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { groupPaths, IGNORED_CHANGED_MAX, IGNORED_LIST_MAX, ignoredChanges } from "../lib/git.ts";

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "ralph-git-"));
  execFileSync("git", ["init", "--quiet", dir]);
  writeFileSync(join(dir, ".gitignore"), ".investigations/\ntarget/\n.ralph/\n*.log\n");
  return dir;
};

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
