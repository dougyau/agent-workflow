// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Backlog } from "../lib/backlog.ts";
import * as P from "../lib/progress.ts";

const backlog = {
  tasks: [
    { id: "a", title: "Add a", status: "done" },
    { id: "b", title: "Add b", status: "pending" },
    { id: "c", title: "Old", status: "obsolete" },
  ],
} as unknown as Backlog;
const run: P.RunInfo = { specId: "s", specPath: "/specs/s.md", branch: "ralph/s", worktree: "/w" };

test("a progress note carries the event, where the backlog stands and the cycle budget", () => {
  const value = P.note(run, 3, 9, { kind: "dispatch-rejected", reason: "x".repeat(2000) }, backlog);
  assert.deepEqual(value.backlog, { done: ["a"], pending: [{ id: "b", title: "Add b" }], obsolete: ["c"] });
  assert.equal(value.cycle, 3);
  assert.equal(value.cycleLimit, 9);
  assert.ok(value.event.kind === "dispatch-rejected" && value.event.reason.length <= 600);
});

test("a task note keeps gates and review scores; long reasons and gap lists are cut", () => {
  const task: P.TaskOutcome = {
    id: "b",
    title: "Add b",
    end: "gaps",
    attempts: 2,
    repairs: 0,
    reason: "line\n".repeat(500),
    gates: [{ id: "has-b", status: "fail" }],
    reviews: [{ verdict: "revise", scores: [{ member: "opus", scores: { completeness: 8 } }] }],
  };
  const value = P.note(run, 2, 9, { kind: "task", task }, backlog);
  assert.ok(value.event.kind === "task");
  assert.ok(!value.event.task.reason!.includes("\n") && value.event.task.reason!.length <= 600);
  assert.deepEqual(value.event.task.gates, [{ id: "has-b", status: "fail" }]);
  const gaps = P.note(run, 5, 9, { kind: "final-gaps", source: "acceptance", gaps: Array(30).fill("gap") }, backlog);
  assert.ok(gaps.event.kind === "final-gaps" && gaps.event.gaps.length === 10);
});

test("selected, gates and review notes keep what the thread shows; a long review reason is cut", () => {
  const selected = P.note(run, 1, 9, { kind: "selected", task: { id: "b", title: "Add b", gates: ["has-b"] } }, backlog);
  assert.deepEqual(selected.event, { kind: "selected", task: { id: "b", title: "Add b", gates: ["has-b"] } });
  const gates = P.note(run, 1, 9, { kind: "gates", task: "b", attempt: 2, gates: [{ id: "has-b", status: "pass" }], metric: null, next: "review" }, backlog);
  assert.ok(gates.event.kind === "gates" && gates.event.next === "review");
  const review = P.note(run, 1, 9, { kind: "review", task: "b", round: 1, verdict: "revise", reason: "r".repeat(2000), scores: [] }, backlog);
  assert.ok(review.event.kind === "review" && review.event.reason.length <= 600);
});

test("the brief asks the thread to show what matters, change nothing, and gives the JSON on one line", () => {
  const text = P.brief(P.note(run, 1, 4, { kind: "ended", outcome: "complete" }, backlog));
  assert.match(text, /spec s/);
  assert.match(text, /change nothing\nand start nothing/);
  assert.match(text, /t3 workflow signal/);
  const json = text.split("```json\n")[1].split("\n```")[0];
  assert.ok(!json.includes("\n"));
  assert.equal(JSON.parse(json).event.outcome, "complete");
});
