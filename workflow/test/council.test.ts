// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { test } from "node:test";
import * as C from "../lib/council-core.ts";
import { DEFAULTS } from "../lib/models.ts";

const finding = (severity: C.Finding["severity"]): C.Finding => ({ severity, claim: "c", evidence: "e" });
const report = (score: number | null, findings: C.Finding[] = []): C.MemberReport => ({ score, summary: "s", findings });
const disposition = (id: string, extra: Partial<C.Disposition> = {}): C.Disposition => ({
  id,
  decision: "include",
  classification: "scoped-defect",
  requirement: "req 1",
  reason: "r",
  ...extra,
});

const scores = (...values: Array<number | null>): C.MemberScore[] =>
  values.map((score, index) => ({ member: `m${index + 1}`, score }));

test("needs members from two providers", () => {
  const [opus, sol] = DEFAULTS.review.members;
  assert.equal(C.membersProblem([opus, sol]), undefined);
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
  const base = { findings, threshold: 8, mutated: false };
  assert.equal(C.decide({ ...base, scores: scores(6, 9), dispositions: [disposition("m1-1")] }).verdict, "revise");
  const discarded = [disposition("m1-1", { decision: "discard" })];
  assert.equal(C.decide({ ...base, scores: scores(6, 9), dispositions: discarded }).verdict, "contested");
  assert.equal(C.decide({ ...base, scores: scores(8, 10), dispositions: discarded }).verdict, "admit");
  assert.equal(C.decide({ ...base, scores: scores(null, 10), dispositions: discarded }).verdict, "contested");
});

test("only an in-scope defect that is not a nit can be included", () => {
  const findings = C.numberFindings([{ member: "a", report: report(9, [finding("nit"), finding("major"), finding("major")]) }]);
  const decision = C.decide({
    findings,
    scores: scores(9, 9),
    threshold: 8,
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
  const decision = C.decide({ findings, scores: scores(9, 9), threshold: 8, mutated: false, dispositions: [disposition("zz")] });
  assert.equal(decision.dispositions[0].decision, "uncertain");
  assert.equal(decision.verdict, "admit");
});

test("incomplete when a member fails, the synthesis is missing, or the checkout changed", () => {
  const findings = C.numberFindings([{ member: "a", report: report(9, [finding("major")]) }]);
  const failed: C.MemberScore[] = [{ member: "m1", score: 9 }, { member: "m2", score: null, failed: "timeout" }];
  const base = { findings, threshold: 8, mutated: false, dispositions: [] };
  assert.equal(C.decide({ ...base, scores: failed }).verdict, "incomplete");
  assert.equal(C.decide({ ...base, scores: scores(9, 9), dispositions: null }).verdict, "incomplete");
  assert.equal(C.decide({ ...base, scores: scores(9, 9), mutated: true }).verdict, "incomplete");
});

test("renders the council table with one column per round", () => {
  const table = C.councilTable([scores(7, 8), scores(9, null)]);
  assert.match(table, /Rounds: 2/);
  assert.match(table, /\| m1 \| 7\/10 \| 9\/10 \|/);
  assert.match(table, /\| m2 \| 8\/10 \| no score \|/);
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
  assert.match(repair, /\[m1-1\] major \(x\.ts:3\)/);
  assert.match(repair, /Suggested fix: copy it/);
  assert.doesNotMatch(repair, /m1-2/);
  const prior = C.priorText([round], "Sorted a copy.");
  assert.match(prior, /Round 1: revise\.\nAdmitted, to be fixed:\n- \[m1-1\]/);
  assert.match(prior, /Discarded:\n- \[m1-2\] c \(style\)/);
  assert.match(prior, /Changes since, as the author reports them:\nSorted a copy\./);
});
