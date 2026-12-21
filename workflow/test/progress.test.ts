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
  const value = P.note(run, 3, 9, { kind: "ended", outcome: "stopped", reason: "x".repeat(2000) }, backlog);
  assert.deepEqual(value.backlog, { done: ["a"], pending: [{ id: "b", title: "Add b" }], obsolete: ["c"] });
  assert.equal(value.cycle, 3);
  assert.equal(value.cycleLimit, 9);
  assert.ok(value.event.kind === "ended" && value.event.reason!.length <= 1000);
});

test("long gap lists are cut", () => {
  const diagnostic = "x".repeat(400) + "missing preview";
  const gaps = P.note(run, 5, 9, { kind: "final-gaps", source: "acceptance", gaps: Array(30).fill(diagnostic) }, backlog);
  assert.ok(gaps.event.kind === "final-gaps" && gaps.event.gaps.length === 10);
  assert.equal(gaps.event.gaps[0], diagnostic);
});

test("the brief asks the thread to show what matters, change nothing, and gives the JSON on one line", () => {
  const text = P.brief(P.note(run, 1, 4, { kind: "ended", outcome: "complete" }, backlog));
  assert.match(text, /spec s/);
  assert.match(text, /Never signal, edit files/);
  assert.match(text, /html_preview.*html_render/);
  const json = text.split("```json\n")[1].split("\n```")[0];
  assert.ok(!json.includes("\n"));
  assert.equal(JSON.parse(json).event.outcome, "complete");
});
