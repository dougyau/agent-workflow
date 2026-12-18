// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { matchRecords, patternsProblems, RECORD_MAX_BYTES, restoreRecords, saveRecords } from "../lib/records.ts";

const tree = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "ralph-records-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
};

test("patterns match names with * and ?, and any folders with **", async () => {
  const dir = tree({ "a/r.md": "", "a/r.log": "", "a/pr/x.md": "", "a/pr/deep/y.md": "", "a/b/r.md": "", "q1.md": "" });
  try {
    assert.deepEqual(await matchRecords(dir, ["a/*.md"]), ["a/r.md"]);
    assert.deepEqual(await matchRecords(dir, ["a/pr/**"]), ["a/pr/deep/y.md", "a/pr/x.md"]);
    assert.deepEqual(await matchRecords(dir, ["a/**/r.md", "q?.md"]), ["a/b/r.md", "a/r.md", "q1.md"]);
    assert.deepEqual(await matchRecords(dir, ["missing/*.md"]), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a discarded cycle puts the records back: changed and removed ones return, new ones go", async () => {
  const dir = tree({ "a/review-list.md": "before", "a/pr/x.md": "draft", "a/run.log": "log", "a/huge.md": "x".repeat(RECORD_MAX_BYTES + 1) });
  const saved = join(dir, ".ralph", "s.records");
  try {
    const result = await saveRecords(dir, ["a/*.md", "a/pr/**"], saved);
    assert.equal(result.saved, 2);
    assert.deepEqual(result.large, ["a/huge.md"]);

    writeFileSync(join(dir, "a/review-list.md"), "before + 17 stale entries");
    rmSync(join(dir, "a/pr/x.md"));
    mkdirSync(join(dir, "a/pr/sub"));
    writeFileSync(join(dir, "a/pr/sub/y.md"), "new");
    writeFileSync(join(dir, "a/new.md"), "new");
    writeFileSync(join(dir, "a/run.log"), "changed log");
    writeFileSync(join(dir, "a/huge.md"), "changed huge");

    const restored = await restoreRecords(dir, saved);
    assert.deepEqual(restored.restored.sort(), ["a/pr/x.md", "a/review-list.md"]);
    assert.deepEqual(restored.removed.sort(), ["a/new.md", "a/pr/sub/y.md"]);
    assert.equal(readFileSync(join(dir, "a/review-list.md"), "utf8"), "before");
    assert.equal(readFileSync(join(dir, "a/pr/x.md"), "utf8"), "draft");
    assert.equal(existsSync(join(dir, "a/new.md")), false);
    // Not a record, and too large to save: both stay as the cycle left them.
    assert.equal(readFileSync(join(dir, "a/run.log"), "utf8"), "changed log");
    assert.equal(readFileSync(join(dir, "a/huge.md"), "utf8"), "changed huge");
    // Putting back twice changes nothing more.
    assert.deepEqual(await restoreRecords(dir, saved), { removed: [], restored: [], large: ["a/huge.md"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without patterns or a save, nothing is saved or put back", async () => {
  const dir = tree({ "a/r.md": "x" });
  const saved = join(dir, ".ralph", "s.records");
  try {
    assert.deepEqual(await saveRecords(dir, [], saved), { saved: 0, large: [] });
    writeFileSync(join(dir, "a/r.md"), "y");
    assert.deepEqual(await restoreRecords(dir, saved), { removed: [], restored: [], large: [] });
    assert.equal(readFileSync(join(dir, "a/r.md"), "utf8"), "y");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("record patterns stay inside the checkout and out of the run's own state", () => {
  assert.deepEqual(patternsProblems([".investigations/test-audit/*.md", ".investigations/test-audit/pr/**"]), []);
  for (const bad of ["/etc/*", "../x/*.md", "a/./b", "a//b", ".ralph/*.json", ".git/config", ""]) {
    assert.equal(patternsProblems([bad]).length, 1, bad);
  }
});
