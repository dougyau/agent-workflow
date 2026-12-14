// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { test } from "node:test";
import * as B from "../lib/backlog.ts";
import * as Brief from "../lib/briefs.ts";
import * as C from "../lib/council-core.ts";

const context: Brief.Context = { specId: "s", specPath: "/specs/s.md", specText: "Do X.", branch: "ralph/s", notes: "/w/.ralph/notes.md" };
const backlog = B.empty("s", "d");
const task = { id: "a", title: "A", goal: "g", expectedResult: "r", specRefs: [], dependsOn: [], gates: [], metric: null, status: "pending", history: [], progress: { best: null, stalls: 0 } } as unknown as B.Task;
const skillsOf = (brief: string) => (brief.split("## Skills")[1] ?? "").split("\n## ")[0];

test("each role asks for the skills Pitako gave it, by the names Claude and Codex use", () => {
  const dispatcher = skillsOf(Brief.dispatcher(context, backlog, { path: "/a.json", backlog: "/b.json", schema: "{}", draft: null, rejection: undefined }));
  assert.match(dispatcher, /`ponytail:ponytail` in Claude, `\$ponytail:ponytail` in Codex/);
  assert.match(dispatcher, /scope-discipline/);

  const worker = skillsOf(Brief.worker(context, backlog, task));
  assert.match(worker, /ponytail at level full/);
  assert.match(worker, /verify-behavior: mode verify/);

  assert.match(skillsOf(Brief.compliance(context, backlog)), /verify-behavior/);
  assert.doesNotMatch(skillsOf(Brief.compliance(context, backlog)), /ponytail/);

  const target = { kind: "diff" as const, reference: "r", base: "HEAD" };
  const member = skillsOf(C.memberBrief({ members: 2, target, material: "m", brief: "b" }));
  assert.match(member, /`ponytail:ponytail-review` in Claude, `\$ponytail:ponytail-review` in Codex/);
  assert.match(member, /verify-behavior: mode review-diff/);
  const synthesis = skillsOf(C.synthesisBrief({ target, material: "m", brief: "b", reports: [], findings: [] }));
  assert.match(synthesis, /scope-discipline/);
  assert.doesNotMatch(synthesis, /ponytail/);
});

test("the dispatcher brief lists the tasks and gaps and points at the backlog file, so a large backlog still fits", () => {
  // Like the run that broke: 45 tasks of about 3,400 characters each made a 214,000-character brief.
  const big = (id: number): B.Task =>
    ({ ...task, id: `t${id}`, title: `Task ${id}`, goal: "g".repeat(3000), dependsOn: id > 0 ? [`t${id - 1}`] : [], progress: { best: null, stalls: 0 }, history: [] }) as unknown as B.Task;
  const tasks = Array.from({ length: 45 }, (_, id) => big(id));
  const finalGaps = Array.from({ length: 45 }, (_, id) => `gap ${id} ${"h".repeat(2000)}`);
  const findings = Array.from({ length: 20 }, (_, id) => `finding ${id} ${"f".repeat(2000)}`);
  const brief = Brief.dispatcher(context, { ...backlog, tasks, finalGaps, findings }, { path: "/a.json", backlog: "/repo/.ralph/s.backlog.json", schema: "{}", draft: null, rejection: undefined });
  assert.ok(brief.length < 30_000, `brief has ${brief.length} characters`);
  assert.match(brief, /Every task in full .* is in \/repo\/\.ralph\/s\.backlog\.json/);
  assert.match(brief, /^- t44 \[pending\] Task 44; after: t43$/m);
  assert.match(brief, /Each in full under finalGaps in \/repo\/\.ralph\/s\.backlog\.json/);
  assert.doesNotMatch(brief, /g{1000}|h{1000}|f{1000}/);
});

test("the dispatcher and the worker read the notes file and may write it; a repair adds its rule there", () => {
  const notesOf = (brief: string) => (brief.split("## Notes")[1] ?? "").split("\n## ")[0];
  const dispatcher = Brief.dispatcher(context, backlog, { path: "/a.json", backlog: "/b.json", schema: "{}", draft: null, rejection: undefined });
  assert.match(dispatcher, /The only files you write are your answer:[\s\S]*and the notes file named below/);
  assert.match(notesOf(dispatcher), /\/w\/\.ralph\/notes\.md[\s\S]*merge duplicates/);
  assert.match(notesOf(Brief.worker(context, backlog, task)), /\/w\/\.ralph\/notes\.md[\s\S]*Add to it a durable fact/);
  assert.match(Brief.repair(2, "- f"), /add that rule to the notes file/);
});

test("the dispatcher groups related work by outcome and diagnoses failures before splitting", () => {
  const brief = Brief.dispatcher(context, backlog, { path: "/a.json", backlog: "/b.json", schema: "{}", draft: null, rejection: undefined });
  assert.match(brief, /one verifiable outcome per task/);
  assert.match(brief, /Shared gates alone do not justify combining unrelated work/);
  assert.match(brief, /Redirect pending dependents/);
  assert.match(brief, /rejected or stalled task, diagnose the cause from its history/);
  assert.doesNotMatch(brief, /Smaller tasks pass review far more often|was usually too large/);
});

test("follow-ups reach the dispatcher, and the reviews are told not to raise them again", () => {
  const kept = { ...backlog, followUps: ["Race already on base in poll.ts."] };
  const dispatcher = Brief.dispatcher(context, kept, { path: "/a.json", backlog: "/b.json", schema: "{}", draft: null, rejection: undefined });
  assert.match(dispatcher, /## Follow-ups\n\n- Race already on base in poll\.ts\./);
  assert.match(dispatcher, /When the spec covers one,\s+add a task for it/);
  for (const review of [Brief.review(context, kept, task), Brief.finalReview(context, kept)]) {
    assert.match(review, /## Already recorded for later\n\n.*Do not raise them again[\s\S]*- Race already on base/);
  }
  assert.doesNotMatch(Brief.review(context, backlog, task), /Already recorded for later/);
});

test("only v3 gives task and branch reviewers the private build directory policy", () => {
  const reviews = (ctx: Brief.Context) => [Brief.review(ctx, backlog, task), Brief.finalReview(ctx, backlog)];
  for (const brief of reviews({ ...context, version: 3 })) {
    assert.match(brief, /check free space[\s\S]*Never build in \/tmp or provider scratchpads/);
    assert.match(brief, /mktemp -d[\s\S]*clean only that directory[\s\S]*Never purge shared caches/);
  }
  for (const brief of reviews({ ...context, version: 2 })) assert.doesNotMatch(brief, /## Review resources/);
});

test("only v3 task reviews reconsider recorded defects brought into scope by the task", () => {
  const kept = { ...backlog, followUps: ["Race already on base in poll.ts."] };
  const v3 = { ...context, version: 3 as const };
  const brief = Brief.review(v3, kept, task);
  assert.match(brief, /## Already recorded for later\n\n.*Do not raise them again .*unless a change in this task makes one of them part of the change\..*normal severity\.\n\n- Race already on base/);
  assert.equal(brief.match(/unless a change in this task/g)?.length, 1);
  for (const review of [Brief.review({ ...context, version: 2 }, kept, task), Brief.finalReview(v3, kept)]) {
    assert.match(review, /Do not raise them again as findings of this change\.\n\n- Race already on base/);
    assert.doesNotMatch(review, /unless a change in this task/);
  }
});

test("v3 keeps pending work and dependencies inline while pointing to older tasks", () => {
  const done = Array.from({ length: 160 }, (_, i) => ({
    ...task, id: "previous-" + i, title: "Prior independent task " + i, status: "done" as const,
  }));
  const current = { ...task, dependsOn: ["previous-7"] };
  const tasks = [...done, current, { ...task, id: "upcoming", title: "Upcoming work" }];
  const before = Brief.review(context, { ...backlog, tasks }, current);
  const after = Brief.review({ ...context, version: 3 }, { ...backlog, tasks }, current);
  assert.ok(after.length < before.length / 2);
  assert.match(after, /previous-7 \(done\)/);
  assert.match(after, /Upcoming work/);
  assert.doesNotMatch(after, /previous-8 \(done\)/);
  assert.match(after, /\.ralph\/s\.backlog\.json/);
  assert.match(after, /most likely counterexample/);
  assert.ok(after.includes(context.specText));
});
