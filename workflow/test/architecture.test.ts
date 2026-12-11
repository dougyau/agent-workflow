// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "../lib/architecture-core.ts";
import { architectureModels, DEFAULTS, MODELS_FILE, readModelsFile } from "../lib/models.ts";

const attack = (severity: A.Attack["severity"], claim = "c"): A.Attack => ({ kind: "flaw", severity, claim, evidence: "a.ts:1" });
const context = (codegraph: boolean): A.Context => ({ id: "d", decisionPath: "/d.md", decisionText: "Decide X.", codegraph });

test("attacks get ids the judge answers, and a missing disposition counts as uncertain", () => {
  const numbered = A.numberAttacks("x1", "opus", "plan of sol", { findings: [attack("major"), attack("minor")], summary: "" });
  assert.deepEqual(numbered.map((item) => [item.id, item.by, item.target]), [
    ["x1-1", "opus", "plan of sol"],
    ["x1-2", "opus", "plan of sol"],
  ]);
  assert.deepEqual(A.numberAttacks("x2", "sol", "plan of opus", null), []);

  const settled = A.settle(numbered, [{ id: "x1-1", decision: "accept", reason: "confirmed at a.ts:1" }]);
  assert.deepEqual(settled.map((item) => [item.id, item.decision]), [
    ["x1-1", "accept"],
    ["x1-2", "uncertain"],
  ]);
  assert.equal(settled[1].reason, "the judge gave no disposition");
});

test("only accepted blocker or major attacks call for another round", () => {
  const settled = A.settle(
    [...A.numberAttacks("f1-1", "a", "final plan", { findings: [attack("minor"), attack("blocker"), attack("major")], summary: "" })],
    [
      { id: "f1-1-1", decision: "accept", reason: "r" },
      { id: "f1-1-2", decision: "reject", reason: "r" },
      { id: "f1-1-3", decision: "uncertain", reason: "r" },
    ],
  );
  assert.deepEqual(A.serious(settled), []);
  const again = A.settle(A.numberAttacks("f2-1", "a", "final plan", { findings: [attack("major")], summary: "" }), [
    { id: "f2-1-1", decision: "accept", reason: "r" },
  ]);
  assert.equal(A.serious(again).length, 1);
});

test("briefs name the files each agent may write, and CodeGraph only when indexed", () => {
  const author = A.authorBrief(context(true), "/r/.architecture/d/plan-1-opus.md");
  assert.match(author, /The only file you may write is \/r\/\.architecture\/d\/plan-1-opus\.md/);
  assert.match(author, /codegraph_explore/);
  assert.match(author, /## Decision \(\/d\.md\)\n\nDecide X\./);
  assert.doesNotMatch(A.authorBrief(context(false), "/p.md"), /CodeGraph/);
  // One plan: options are decided now, never deferred to a "-extra" plan.
  assert.match(author, /One plan\. Do not split the work into a plan and a follow-up, "-extra" or later-phase plan/);
  assert.match(author, /it is never a second plan/);
  assert.match(A.crossAttackBrief("sol", "/p.md"), /a split\n  into a follow-up, "-extra" or later-phase plan/);

  const judge = A.judgeBrief(
    context(false),
    "/r/plan.md",
    [
      { label: "opus", path: "/r/p1.md", summary: "s1", questions: [] },
      { label: "sol", path: "/r/p2.md", summary: "s2", questions: [] },
    ],
    A.numberAttacks("x1", "opus", "plan of sol", { findings: [attack("major")], summary: "" }),
  );
  assert.match(judge, /opus: \/r\/p1\.md/);
  assert.match(judge, /"id": "x1-1"/);
  assert.match(judge, /The only file you may write is \/r\/plan\.md/);
  assert.match(judge, /"Origin"/);

  const earlier = A.settle(A.numberAttacks("x1", "a", "b", { findings: [attack("major", "old claim")], summary: "" }), [
    { id: "x1-1", decision: "reject", reason: "refuted" },
  ]);
  assert.match(A.finalAttackBrief("/r/plan.md", 2, earlier), /round 2[\s\S]*old claim[\s\S]*refuted/);
  assert.match(A.crossAttackBrief("sol", "/r/p2.md"), /write no files/);
});

test("the memo puts the plan first, then the attacks per round, answers and disagreements", () => {
  const settled = A.settle(A.numberAttacks("x1", "opus", "plan of sol", { findings: [attack("major", "a | b")], summary: "" }), [
    { id: "x1-1", decision: "accept", reason: "seen\nin a.ts" },
  ]);
  const text = A.memo({
    id: "d",
    status: "unresolved",
    decisionPath: "/d.md",
    plan: "## Recommendation\n\nDo Y.",
    authors: [{ label: "opus", path: "/p1.md", summary: "Y" }],
    judge: "gpt-6.2-sol",
    rounds: [
      { name: "Cross attacks", settled },
      { name: "Round 1 on the final plan", settled: [] },
    ],
    answers: [{ id: "q1", question: "Keep Z?", outcome: "accepted", answer: "yes" }],
    disagreements: ["Z vs W"],
  });
  assert.ok(text.indexOf("Do Y.") < text.indexOf("## How this plan was reached"));
  assert.match(text, /Status: unresolved \(a serious attack still accepted/);
  assert.match(text, /\| x1-1 \| opus → plan of sol \| major \| flaw \| a \\\| b \| accept \| seen in a\.ts \|/);
  assert.match(text, /### Round 1 on the final plan\n\nNo attacks\./);
  assert.match(text, /- q1: Keep Z\? → accepted: yes/);
  assert.match(text, /## Open disagreements\n\n- Z vs W/);
});

test("architecture models: Opus and Astra write, Astra judges, and models.json names them", async () => {
  assert.deepEqual(
    architectureModels({}, {}).authors.map((model) => model.model),
    ["claude-opus-5-5", "gpt-6.3-astra"],
  );
  assert.equal(architectureModels({}, {}).judge.model, "gpt-6.3-astra");
  assert.equal(architectureModels({}, { judge: DEFAULTS.ralph.dispatcher }).judge.model, "claude-opus-5-5");
  const file = await readModelsFile(MODELS_FILE);
  assert.equal(file.architecture?.authors?.length, 2);
  assert.equal(file.architecture?.judge?.model, "gpt-6.3-astra");
});

test("the starting thread asks in chat and answers later; what it leaves out stays open", () => {
  const questions: A.Question[] = [
    { id: "q1", question: "Keep Z?", recommendation: "Keep it", reason: "r1" },
    { id: "q2", question: "Drop W?", recommendation: "Drop it", reason: "r2" },
    { id: "q3", question: "Rename V?", recommendation: "No", reason: "r3" },
  ];
  const brief = A.threadQuestionsBrief("d", "/r/plan.md", questions);
  assert.match(brief, /3 questions/);
  assert.match(brief, /end your turn WITHOUT calling t3_submit_output/);
  assert.match(brief, /"id": "q2"/);

  assert.deepEqual(
    A.repliedAnswers(questions, {
      answers: [
        { id: "q2", outcome: "answered", answer: "keep W" },
        { id: "q1", outcome: "accepted", answer: "" },
      ],
    }),
    [
      { id: "q1", question: "Keep Z?", outcome: "accepted", answer: "Keep it" },
      { id: "q2", question: "Drop W?", outcome: "answered", answer: "keep W" },
      { id: "q3", question: "Rename V?", outcome: "deferred", answer: "not answered" },
    ],
  );
});

test("the report tells the starting thread where the memo is and to go on with its task", () => {
  const report = { outcome: "unresolved" as const, memo: "/r/memo.md", plan: "/r/plan.md", summary: "s", openQuestions: ["q"], disagreements: [] };
  const brief = A.reportBrief("d", report);
  assert.match(brief, /finished unresolved/);
  assert.match(brief, /The memo is \/r\/memo\.md/);
  assert.match(brief, /go on with that task now/);
  assert.match(A.reportBrief("d", { ...report, outcome: "complete" }), /has finished\./);
});
