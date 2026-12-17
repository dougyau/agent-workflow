// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { test } from "node:test";
import * as C from "../lib/council-core.ts";
import { DEFAULTS } from "../lib/models.ts";

const finding = (severity: C.Finding["severity"], dimension: C.Dimension = "correctness"): C.Finding => ({
  dimension,
  severity,
  claim: "c",
  evidence: "e",
});
const all = (value: number): C.Scores => ({ completeness: value, correctness: value, scope: value, simplicity: value });
const report = (score: number | null, findings: C.Finding[] = []): C.MemberReport => ({
  scores: score === null ? null : all(score),
  summary: "s",
  findings,
});
const disposition = (id: string, extra: Partial<C.Disposition> = {}): C.Disposition => ({
  id,
  decision: "include",
  classification: "scoped-defect",
  requirement: "req 1",
  reason: "r",
  ...extra,
});

const scores = (...values: Array<number | C.Scores | null>): C.MemberScore[] =>
  values.map((value, index) => ({ member: `m${index + 1}`, scores: typeof value === "number" ? all(value) : value }));

test("needs members from two providers", () => {
  const [opus, astra] = DEFAULTS.review.members;
  assert.equal(C.membersProblem([opus, astra]), undefined);
  assert.match(C.membersProblem([opus, opus]) ?? "", /at least 2 providers/);
});

test("numbers findings per member", () => {
  const findings = C.numberFindings([
    { member: "a", report: report(7, [finding("major"), finding("nit")]) },
    { member: "b", report: null },
    { member: "c", report: report(9, [finding("minor")]) },
  ]);
  assert.deepEqual(findings.map((f) => `${f.id}:${f.member}`), ["m1-1:a", "m1-2:a", "m3-1:c"]);
});

test("admit, revise and contested", () => {
  const findings = C.numberFindings([{ member: "a", report: report(6, [finding("major")]) }]);
  const base = { findings, threshold: 10, mutated: false };
  assert.equal(C.decide({ ...base, scores: scores(6, 10), dispositions: [disposition("m1-1")] }).verdict, "revise");
  const discarded = [disposition("m1-1", { decision: "discard" })];
  assert.equal(C.decide({ ...base, scores: scores(6, 10), dispositions: discarded }).verdict, "contested");
  assert.equal(C.decide({ ...base, scores: scores(10, 10), dispositions: discarded }).verdict, "admit");
});

test("a member that gave no scores did not review, so one 10 is not enough", () => {
  const decision = C.decide({ findings: [], threshold: 10, mutated: false, scores: scores(null, 10), dispositions: [] });
  assert.equal(decision.verdict, "incomplete");
  assert.match(decision.reason, /m1: no scores/);
});

test("every question must reach the threshold", () => {
  const base = { findings: [], dispositions: [], threshold: 10, mutated: false };
  const lowScope = { completeness: 10, correctness: 10, scope: 9, simplicity: 10 };
  const decision = C.decide({ ...base, scores: scores(10, lowScope) });
  assert.equal(decision.verdict, "contested");
  assert.match(decision.reason, /m2 gave completeness 10, correctness 10, scope 9, simplicity 10/);
  assert.equal(C.decide({ ...base, scores: scores(10, 10) }).verdict, "admit");
  // A live review that leaves out simplicity is not admitted; an old journal keeps its verdict.
  const noSimplicity = { completeness: 10, correctness: 10, scope: 10 };
  assert.equal(C.decide({ ...base, requireSimplicity: true, scores: scores(10, noSimplicity) }).verdict, "contested");
  assert.equal(C.decide({ ...base, scores: scores(10, noSimplicity) }).verdict, "admit");
});

test("a conflict in the brief outranks the findings to fix", () => {
  const findings = C.numberFindings([{ member: "a", report: report(5, [finding("major", "scope")]) }]);
  const decision = C.decide({
    findings,
    scores: scores(5, 10),
    dispositions: [disposition("m1-1")],
    conflict: "goal needs X, which the spec excludes",
    threshold: 10,
    mutated: false,
  });
  assert.equal(decision.verdict, "conflict");
  assert.match(decision.reason, /spec excludes/);
});

test("only an in-scope defect that is not a nit can be included", () => {
  const findings = C.numberFindings([{ member: "a", report: report(9, [finding("nit"), finding("major"), finding("major")]) }]);
  const decision = C.decide({
    findings,
    scores: scores(10, 10),
    threshold: 10,
    mutated: false,
    dispositions: [
      disposition("m1-1"),
      disposition("m1-2", { classification: "out-of-scope" }),
      disposition("m1-3", { classification: "uncertain" }),
    ],
  });
  assert.deepEqual(decision.dispositions.map((d) => d.decision), ["discard", "discard", "uncertain"]);
  assert.equal(decision.verdict, "admit");
});

test("missing dispositions are uncertain and unknown ids are ignored", () => {
  const findings = C.numberFindings([{ member: "a", report: report(9, [finding("major")]) }]);
  const decision = C.decide({ findings, scores: scores(10, 10), threshold: 10, mutated: false, dispositions: [disposition("zz")] });
  assert.equal(decision.dispositions[0].decision, "uncertain");
  assert.equal(decision.verdict, "admit");
});

test("incomplete when a member fails, the synthesis is missing, or the checkout changed", () => {
  const findings = C.numberFindings([{ member: "a", report: report(9, [finding("major")]) }]);
  const failed: C.MemberScore[] = [{ member: "m1", scores: all(9) }, { member: "m2", scores: null, failed: "timeout" }];
  const base = { findings, threshold: 8, mutated: false, dispositions: [] };
  assert.equal(C.decide({ ...base, scores: failed }).verdict, "incomplete");
  assert.equal(C.decide({ ...base, scores: scores(9, 9), dispositions: null }).verdict, "incomplete");
  assert.equal(C.decide({ ...base, scores: scores(9, 9), mutated: true }).verdict, "incomplete");
});

test("renders the council table with one column per round", () => {
  const table = C.councilTable([scores(7, { completeness: 10, correctness: 8, scope: 9 }), scores(10, null)]);
  assert.match(table, /Rounds: 2\. Scores out of 10: completeness · correctness · scope · simplicity\./);
  assert.match(table, /\| m1 \| 7 · 7 · 7 · 7 \| 10 · 10 · 10 · 10 \|/);
  // A report journaled before simplicity existed shows a dash, not an invented score.
  assert.match(table, /\| m2 \| 10 · 8 · 9 · – \| no scores \|/);
});

test("repair and prior texts carry only what the synthesis decided", () => {
  const findings = C.numberFindings([
    { member: "a", report: report(5, [{ ...finding("major"), file: "x.ts", line: 3, fix: "copy it" }, finding("minor")]) },
  ]);
  const round: C.RoundSummary = {
    verdict: "revise",
    findings,
    dispositions: [disposition("m1-1", { reason: "confirmed" }), disposition("m1-2", { decision: "discard", reason: "style" })],
  };
  const repair = C.repairText(round);
  assert.match(repair, /^- \[m1-1\] correctness, major \(x\.ts:3\)/);
  assert.equal(C.includedFindings(round).length, 1);
  assert.match(repair, /Suggested fix: copy it/);
  assert.doesNotMatch(repair, /m1-2/);
  const prior = C.priorText([round], "Sorted a copy.");
  assert.match(prior, /Round 1: revise\.\nAdmitted, to be fixed:\n- \[m1-1\]/);
  assert.match(prior, /Discarded:\n- \[m1-2\] c \(style\)/);
  assert.match(prior, /Changes since, as the author reports them:\nSorted a copy\./);
});

test("a discarded real defect outside the target is kept for later; the synthesis sees earlier rounds", () => {
  const findings = C.numberFindings([{ member: "a", report: report(9, [finding("major"), finding("major"), finding("minor")]) }]);
  const decision = C.decide({
    scores: scores(10, 10),
    findings,
    dispositions: [
      disposition("m1-1", { decision: "discard", classification: "out-of-scope", followUp: "  Race already on base in poll.ts.  " }),
      disposition("m1-2", { decision: "discard", classification: "related-improvement", followUp: null }),
      disposition("m1-3", { followUp: "ignored: an included finding is fixed now, not later" }),
    ],
    threshold: 10,
    mutated: false,
  });
  assert.deepEqual(C.followUps({ verdict: decision.verdict, findings, dispositions: decision.dispositions }), ["Race already on base in poll.ts."]);

  const target: C.Target = { kind: "diff", reference: "branch b" };
  const brief = (prior?: string) => C.synthesisBrief({ target, material: "m", brief: "b", reports: [], findings, prior });
  assert.doesNotMatch(brief(), /## Earlier rounds/);
  assert.match(brief("Round 1: revise."), /## Earlier rounds\n\nRound 1: revise\.\n\nKeep the decision an earlier round made on the same claim/);
});
