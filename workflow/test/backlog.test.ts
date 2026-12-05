// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { test } from "node:test";
import * as B from "../lib/backlog.ts";

const task = (id: string, extra: Partial<B.NewTask> = {}): B.NewTask => ({
  id,
  title: `task ${id}`,
  goal: "g",
  expectedResult: "r",
  specRefs: [],
  dependsOn: [],
  gates: [{ id: "test", command: "true" }],
  metric: null,
  ...extra,
});

const add = (t: B.NewTask): B.Change => ({ kind: "add", task: t, reason: "spec" });

const applied = (backlog: B.Backlog, selection: B.Selection, cycle = 1) => {
  const result = B.applySelection(backlog, selection, backlog.specDigest, cycle);
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result;
};

const rejected = (backlog: B.Backlog, selection: B.Selection) => {
  const result = B.applySelection(backlog, selection, backlog.specDigest, 1);
  assert.equal(result.ok, false);
  return result.ok ? "" : result.reason;
};

const pass = (ids: string[]): B.GateReport => ({
  ran: true,
  metric: null,
  gates: ids.map((id) => ({ id, status: "pass", exit: 0, ms: 1, tail: "" })),
  mutated: false,
});

const failing: B.GateReport = {
  ran: true,
  metric: null,
  gates: [{ id: "test", status: "fail", exit: 1, ms: 1, tail: "boom" }],
  mutated: false,
};

const complete: B.WorkerResult = { work: "w", status: "complete", remaining: [] };

test("builds the backlog and selects a task whose dependencies are done", () => {
  const start = B.empty("spec", "d1");
  const result = applied(start, {
    select: "a",
    changes: [add(task("a")), add(task("b", { dependsOn: ["a"] }))],
    reason: "first",
  });
  assert.equal(result.select, "a");
  assert.deepEqual(B.summary(result.backlog).pending, ["a", "b"]);
  assert.match(rejected(result.backlog, { select: "b", changes: [], reason: "x" }), /waits on a/);
});

test("rejects invalid changes", () => {
  const start = applied(B.empty("spec", "d1"), { select: "a", changes: [add(task("a"))], reason: "x" }).backlog;
  assert.match(rejected(start, { select: "a", changes: [add(task("a"))], reason: "x" }), /already exists/);
  assert.match(rejected(start, { select: "a", changes: [add(task("n", { gates: [] }))], reason: "x" }), /gate/);
  assert.match(rejected(start, { select: "a", changes: [add(task("n", { dependsOn: ["zz"] }))], reason: "x" }), /unknown/);
  assert.match(rejected(start, { select: null, changes: [], reason: "x" }), /still pending/);
  assert.match(rejected(start, { select: "a", changes: [], reason: " " }), /reason/);
});

test("a passing complete attempt is ready; committing marks it done", () => {
  const start = applied(B.empty("spec", "d1"), { select: "a", changes: [add(task("a"))], reason: "x" }).backlog;
  const failed = B.recordAttempt(start, "a", complete, failing);
  assert.equal(failed.ready, false);
  assert.match(failed.diagnosis, /gate test: fail[\s\S]*boom/);
  const ready = B.recordAttempt(failed.backlog, "a", { ...complete, findings: ["use X"], handoff: "in src/a" }, pass(["test"]));
  assert.equal(ready.ready, true);
  assert.equal(B.find(ready.backlog, "a")?.status, "pending");
  assert.deepEqual(ready.backlog.findings, ["use X"]);
  assert.equal(ready.backlog.handoffs.a, "in src/a");
  const done = B.markCommitted(ready.backlog, "a", 1, "abc123", [[{ member: "opus", score: 9 }]]);
  assert.equal(B.find(done, "a")?.status, "done");
  assert.equal(B.find(done, "a")?.commit, "abc123");
  assert.equal(B.find(done, "a")?.reviews?.[0]?.[0]?.score, 9);
  assert.equal(applied(done, { select: null, changes: [], reason: "all done" }).select, null);
});

test("gates that write files never count as done", () => {
  const start = applied(B.empty("spec", "d1"), { select: "a", changes: [add(task("a"))], reason: "x" }).backlog;
  const result = B.recordAttempt(start, "a", complete, { ...pass(["test"]), mutated: true });
  assert.equal(result.ready, false);
  assert.match(result.diagnosis, /changed files/);
});

test("three attempts without improvement stall; a stalled task needs a new definition", () => {
  let backlog = applied(B.empty("spec", "d1"), { select: "a", changes: [add(task("a"))], reason: "x" }).backlog;
  const results = [1, 2, 3, 4].map(() => {
    const result = B.recordAttempt(backlog, "a", complete, failing);
    backlog = result.backlog;
    return result.stalled;
  });
  // The first attempt sets a best value (0 of 1 gates), so stalling takes three more.
  assert.deepEqual(results, [false, false, false, true]);
  backlog = B.endCycle(backlog, "a", 1, "stall", "no progress");
  assert.equal(B.find(backlog, "a")?.progress.stalls, 1);
  assert.match(rejected(backlog, { select: "a", changes: [], reason: "again" }), /without changing its definition/);
  const replanned = applied(backlog, {
    select: "a",
    changes: [{ kind: "update", id: "a", patch: { goal: "smaller goal" }, reason: "narrow it" }],
    reason: "retry narrowed",
  });
  assert.equal(B.find(replanned.backlog, "a")?.progress.nonImproving, 0);
});

test("split replaces a pending task with children", () => {
  const start = applied(B.empty("spec", "d1"), { select: "a", changes: [add(task("a"))], reason: "x" }).backlog;
  const result = applied(start, {
    select: "a1",
    changes: [{ kind: "split", id: "a", tasks: [task("a1"), task("a2", { dependsOn: ["a1"] })], reason: "too big" }],
    reason: "x",
  });
  assert.equal(B.find(result.backlog, "a")?.status, "obsolete");
  assert.equal(B.find(result.backlog, "a1")?.parent, "a");
});

test("a changed spec requires at least one change", () => {
  const start = applied(B.empty("spec", "d1"), { select: "a", changes: [add(task("a"))], reason: "x" }).backlog;
  const result = B.applySelection(start, { select: "a", changes: [], reason: "x" }, "d2", 2);
  assert.equal(result.ok, false);
});
