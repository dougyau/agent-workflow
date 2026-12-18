import assert from "node:assert/strict";
import { test } from "node:test";
import * as B from "../lib/backlog.ts";
import * as Brief from "../lib/briefs.ts";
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

test("final arbitration keeps lone and conflicting findings but collapses identical reproductions from independent providers", () => {
  const bug = { dimension: "correctness", severity: "major", file: "cli", line: 12,
    claim: "help fails", evidence: "exit 1", reproduction: "cli --help -> exit 1" } as const;
  const a = { ...bug, member: "a", id: "m1-1" };
  const b = { ...bug, member: "b", id: "m2-1" };
  const other = { ...a, id: "m1-2", line: 19 };
  const providers = new Map([["a", "codex"], ["b", "claudeAgent"]]);
  const minor = { ...a, id: "m1-3", severity: "minor" as const, requirement: " ", reproduction: null };
  const { direct, pending } = Core.finalDecisions([a, b, other, minor], providers);
  assert.deepEqual(direct.map(d => d.decision), ["include", "discard", "discard"]);
  assert.deepEqual(pending, [other]);
  assert.equal(Core.finalDecisions([a, { ...b, reproduction: null }], providers).pending.length, 2);
  providers.set("b", "codex");
  assert.equal(Core.finalDecisions([a, b], providers).pending.length, 2);
});

test("gateEvidence matches checkpoint subsets by id and standalone compliance keeps full evidence and resources", () => {
  const defs: B.Gate[] = [
    { id: "lint", command: "npm run lint" },
    { id: "unit", command: "npm test", cwd: "pkg" },
  ];
  const runs: B.GateRun[] = [{ id: "unit", status: "pass", exit: 0, ms: 42, tail: "ok" }];
  const shared = Brief.gateEvidence("abc123", defs, runs, "Checkpoint evidence");
  assert.match(shared, /## Checkpoint evidence/);
  assert.match(shared, /"id":"unit".*"cwd":"pkg"/);
  assert.doesNotMatch(shared, /return verdict "blocked"/);

  const backlog: B.Backlog = { ...B.empty("s", "d"), acceptance: defs };
  const ctx: Brief.Context = {
    specId: "s", specPath: "/s.md", specText: "Do X.", branch: "ralph/s",
    acceptance: { head: "abc123", gates: runs },
  };
  const standalone = Brief.compliance(ctx, backlog);
  assert.match(standalone, /## Acceptance evidence/);
  assert.match(standalone, /## Review resources/);
  assert.match(standalone, /return verdict "blocked"/);
});
