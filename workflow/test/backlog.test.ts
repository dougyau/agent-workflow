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

// A selection that keeps the acceptance commands unless it names them.
type Input = Omit<B.Selection, "acceptance" | "guide"> & Partial<Pick<B.Selection, "acceptance" | "guide">>;
const full = (selection: Input): B.Selection => ({ acceptance: null, guide: null, ...selection });
const suite: B.Gate[] = [{ id: "all", command: "npm test" }];

const applied = (backlog: B.Backlog, selection: Input, cycle = 1) => {
  const result = B.applySelection(backlog, full(selection), backlog.specDigest, cycle);
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result;
};

const rejected = (backlog: B.Backlog, selection: Input) => {
  const result = B.applySelection(backlog, full(selection), backlog.specDigest, 1);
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
  const scores = { completeness: 10, correctness: 10, scope: 9 };
  const done = B.markCommitted(ready.backlog, "a", 1, "abc123", [[{ member: "opus", scores }]]);
  assert.equal(B.find(done, "a")?.status, "done");
  assert.equal(B.find(done, "a")?.commit, "abc123");
  assert.equal(B.find(done, "a")?.reviews?.[0]?.[0]?.scores?.scope, 9);
  assert.match(rejected(done, { select: null, changes: [], reason: "all done" }), /no acceptance commands/);
  const finished = applied(done, { select: null, changes: [], acceptance: suite, reason: "all done" });
  assert.equal(finished.select, null);
  assert.deepEqual(finished.backlog.acceptance, suite);
  assert.equal(applied(finished.backlog, { select: null, changes: [], reason: "still done" }).select, null);
});

test("the commit message is the worker's, or the task's title when it wrote none", () => {
  const task = { title: "Add a" };
  assert.equal(B.commitMessage(task, { commitMessage: "  feat: add a\n\nBecause b.\n" }), "feat: add a\n\nBecause b.");
  assert.equal(B.commitMessage(task, { commitMessage: "   " }), "Add a");
  assert.equal(B.commitMessage(task, {}), "Add a");
  assert.equal(B.commitMessage(task, undefined), "Add a");
});

test("acceptance commands must be valid gates", () => {
  const start = B.empty("spec", "d1");
  const select = { select: null, changes: [], reason: "x" };
  assert.match(rejected(start, { ...select, acceptance: [] }), /acceptance needs at least one gate/);
  assert.match(rejected(start, { ...select, acceptance: [...suite, ...suite] }), /repeats a gate id/);
  assert.match(rejected(start, { ...select, acceptance: [{ id: "x", command: " " }] }), /without a command/);
});

test("final-phase gaps must become tasks before anything else", () => {
  const start = applied(B.empty("spec", "d1"), { select: null, changes: [], acceptance: suite, reason: "x" }).backlog;
  const gapped = B.recordFinalGaps(start, ["Compliance: median of an empty list (spec 2.1). Not handled."]);
  assert.match(rejected(gapped, { select: null, changes: [], reason: "fine as is" }), /final phase found gaps/);
  const fixed = applied(gapped, { select: "empty", changes: [add(task("empty"))], reason: "close the gap" });
  assert.equal(fixed.select, "empty");
  assert.deepEqual(fixed.backlog.finalGaps, []);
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

test("repairs after a review do not count toward a stall, and a discarded cycle starts from no progress", () => {
  let backlog = applied(B.empty("spec", "d1"), { select: "a", changes: [add(task("a"))], reason: "x" }).backlog;
  // Like ws-seg-09b: four ready attempts (the first, then three repairs), then one gate failure.
  const reports = [pass(["test"]), pass(["test"]), pass(["test"]), pass(["test"]), failing];
  const stalled = reports.map((report) => {
    const result = B.recordAttempt(backlog, "a", complete, report);
    backlog = result.backlog;
    return result.stalled;
  });
  assert.deepEqual(stalled, [false, false, false, false, false]);
  backlog = B.endCycle(backlog, "a", 1, "rejected", "still defects");
  assert.equal(B.find(backlog, "a")?.progress.nonImproving, 0);
  assert.equal(B.find(backlog, "a")?.progress.best, null);
  assert.equal(B.find(backlog, "a")?.progress.stalls, 0);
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
  const result = B.applySelection(start, full({ select: "a", changes: [], reason: "x" }), "d2", 2);
  assert.equal(result.ok, false);
});

test("a gate cwd must stay inside the checkout", () => {
  const start = B.empty("spec", "d1");
  const outside = (cwd: string) =>
    rejected(start, { select: "a", changes: [add(task("a", { gates: [{ id: "g", command: "true", cwd }] }))], reason: "x" });
  assert.match(outside("/abs/path"), /cwd must be a folder inside the checkout/);
  assert.match(outside("../sibling"), /cwd must be a folder inside the checkout/);
  assert.equal(applied(start, { select: "a", changes: [add(task("a", { gates: [{ id: "g", command: "true", cwd: "crates/x" }] }))], reason: "x" }).select, "a");
});

test("start notes are added once", () => {
  const once = B.addNotes(B.empty("spec", "d1"), ["GPU tests need Lavapipe", "Docker lacks cmake"]);
  const twice = B.addNotes(once, ["GPU tests need Lavapipe", "new note"]);
  assert.deepEqual(twice.human, ["GPU tests need Lavapipe", "Docker lacks cmake", "new note"]);
  assert.equal(B.addNotes(twice, []), twice);
});

test("a long human ruling is kept whole", () => {
  const ruling = "Clamp warm_order to the window. ".repeat(200);
  const backlog = B.addHuman(B.addHuman(B.empty("spec", "d1"), "Docker lacks cmake"), ruling);
  assert.deepEqual(backlog.human, ["Docker lacks cmake", ruling]);
  // Briefs point to the stored rulings instead of repeating them in every prompt.
  assert.deepEqual(B.humanNotes(backlog), [`Human notes are binding rulings. Read every entry of "human" in .ralph/spec.backlog.json and follow them.`]);
  assert.deepEqual(B.humanNotes(B.addHuman(B.empty("spec", "d1"), "Docker lacks cmake")), ["Docker lacks cmake"]);
});

test("bounded gate output still names every failed gate", () => {
  const output = `Acceptance clippy: fail (exit 1) ${"x".repeat(900)}\nAcceptance smoke browser: fail (exit 1) timeout`;
  const note = B.boundGateOutput(output);
  assert.equal(note.match(/Acceptance clippy: fail \(exit 1\)/g)?.length, 1);
  assert.match(note, /Acceptance smoke browser: fail \(exit 1\)/);
  assert.ok(note.length < output.length);
});

test("the guide is set once and kept until replaced", () => {
  const start = B.empty("spec", "d1");
  const set = applied(start, { select: "a", changes: [add(task("a"))], guide: "Records go in audit/<crate>.md.", reason: "x" });
  assert.equal(set.backlog.guide, "Records go in audit/<crate>.md.");
  assert.equal(applied(set.backlog, { select: "a", changes: [], reason: "keep" }).backlog.guide, "Records go in audit/<crate>.md.");
  assert.match(rejected(start, { select: "a", changes: [add(task("a"))], guide: "x".repeat(B.MAX_GUIDE + 1), reason: "x" }), /keep it under/);
});

test("the cycle budget follows the backlog", () => {
  const start = B.empty("spec", "d1");
  assert.equal(B.cycleBudget(start), 3);
  const two = applied(start, { select: "a", changes: [add(task("a")), add(task("b"))], reason: "x" }).backlog;
  assert.equal(B.cycleBudget(two), 7);
});

test("the dispatcher sets record patterns; null keeps them and a bad pattern is rejected", () => {
  const start = applied(B.empty("spec", "d1"), { select: "a", changes: [add(task("a"))], records: ["out/*.md"], reason: "x" }).backlog;
  assert.deepEqual(start.records, ["out/*.md"]);
  assert.deepEqual(applied(start, { select: "a", changes: [], records: null, reason: "keep" }).backlog.records, ["out/*.md"]);
  assert.match(rejected(start, { select: "a", changes: [], records: ["../out/*.md"], reason: "bad" }), /relative to the checkout root/);
});

test("follow-ups are kept once", () => {
  let backlog = B.addFollowUps(B.empty("s", "d"), ["race in poll.ts", "race in poll.ts", "stale doc"]);
  backlog = B.addFollowUps(backlog, ["stale doc", "binaries overwritten"]);
  assert.deepEqual(backlog.followUps, ["race in poll.ts", "stale doc", "binaries overwritten"]);
  assert.equal(B.addFollowUps(backlog, []), backlog);
  // None is dropped for age: the end-of-run report and "Already recorded for later" need them all.
  const many = Array.from({ length: 30 }, (_, index) => `defect ${index}`);
  assert.deepEqual(B.addFollowUps(B.empty("s", "d"), many).followUps, many);
});
