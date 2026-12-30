import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { harness, loadWorkflow } from "./harness.ts";
import { Effect, Schema } from "./shims.ts";

test("v8 schedules visual peers in a shared directory, repairs one slot and isolates actual collisions", async t => {
  await loadWorkflow("../ralph.ts");
  const { readyTasks, waveCandidates, combine, verifySlots } = await import("../lib/waves.ts");
  const worktree = mkdtempSync(join(tmpdir(), "ralph-wave-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=t@example.org",
    "-c", "commit.gpgSign=false", ...args], { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "base");
  const head = git("rev-parse", "HEAD");
  const root = join(worktree, ".ralph", "worktrees", "wave");
  const ids = ["a", "b", "c", "d"];
  const tasks = ids.map(id => ({ id, status: "pending", dependsOn: [], gates: [
    { id, command: "grep -qx ok src/" + (id === "c" ? "a" : id), resources: [] },
    { id: "shared", command: "exit 1", resources: ["db"] },
  ] }));
  const plan = { visual: [{ tasks: ids }], assignments: ids.map(id => ({
    id, component: "ui", highRisk: false, reads: [], writes: ["src/**"], exclusive: ["db"],
  })) };
  const backlog = { tasks, plan };
  const ready = readyTasks(backlog, plan, new Set(), new Set());
  assert.deepEqual(waveCandidates([...ready, { ...ready[0], id: "dependency", reads: ["src/a"] }], 6).candidates, ids);
  const mixed = { ...plan, assignments: [{ ...plan.assignments[0], highRisk: true }, ...plan.assignments.slice(1)] };
  const legacy = readyTasks(backlog, mixed, new Set(), new Set());
  assert.deepEqual(waveCandidates(legacy, 6).candidates, ["b", "c", "d"]);
  const current = readyTasks(backlog, mixed, new Set(), new Set(), true);
  assert.deepEqual(waveCandidates(current, 6).candidates, ["a"]);
  assert.deepEqual(waveCandidates(current.reverse(), 6).candidates, ["d", "c", "b"]);
  const value = { status: "complete", work: "done", remaining: [] };
  const answers = ids.map((id, i) => {
    const cwd = join(root, String(i));
    git("worktree", "add", "-q", "--detach", cwd, head);
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", id === "c" ? "a" : id), id === "b" || id === "d" ? "bad" : "ok");
    if (id === "a") {
      git("-C", cwd, "add", "src/a");
      git("-C", cwd, "commit", "-qm", "worker commit");
    }
    return { outcome: "done", thread: { threadId: id }, value };
  });
  const run = harness({ name: "test", version: 8, payload: Schema.Json, body: () => Effect.gen(function* () {
    let batch = { ids, head, root, worktree, name: "wave", answers,
      local: { slots: 4, input: { backlog, worktree } } };
    while (batch.local) {
      const next = yield* verifySlots(batch);
      if (!next) break;
      batch = next;
    }
    return yield* combine(batch, plan);
  }) }, {}, {
    "wave-worker-2-local-repair": ({ thread }) => {
      assert.equal(thread.threadId, "b");
      writeFileSync(join(root, "1/src/b"), "ok");
      return value;
    },
    "wave-worker-4-local-repair": value,
  }, true);
  await run.run({ before: "wave-worker-2-local-repair" });
  const result = await run.run();
  assert.deepEqual(result.ids, ["a", "b"]);
  assert.deepEqual(result.serial, ["c", "d"]);
  assert.equal(git("show", result.tree + ":src/b"), "ok");
});
