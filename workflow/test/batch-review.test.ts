import assert from "node:assert/strict";
import { test } from "node:test";
import * as Core from "../lib/council-core.ts";

test("batch scores are diagnostic, but explicit minor requirements and scope regressions still block", () => {
  const scores = ["a", "b"].map(member => ({ member, scores: { correctness: 8, completeness: 9, scope: 8 } }));
  const finding: Core.NumberedFinding = {
    id: "m1-1", member: "a", dimension: "correctness", severity: "minor", claim: "lost units", evidence: "sample output",
  };
  const disposition: Core.Disposition = {
    id: finding.id, decision: "include", classification: "scoped-defect", requirement: null, reason: "ambiguous output",
  };
  const input = { threshold: null, mutated: false, scores, findings: [finding], dispositions: [disposition] };
  assert.equal(Core.decide({ ...input, dispositions: [] }).verdict, "incomplete");
  const optional = Core.decide(input);
  assert.equal(optional.verdict, "admit");
  assert.deepEqual(Core.followUps({ ...optional, findings: input.findings }), ["lost units"]);
  assert.equal(Core.decide({ ...input, dispositions: [{ ...disposition, requirement: "print units" }] }).verdict, "revise");
  assert.equal(Core.decide({ ...input, findings: [{ ...finding, dimension: "scope", severity: "major" }] }).verdict, "revise");
});
