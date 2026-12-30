import assert from "node:assert/strict";
import { test } from "node:test";
import * as B from "../lib/backlog.ts";
import * as Brief from "../lib/briefs.ts";
test("gateEvidence matches checkpoint subsets by id", () => {
  const defs: B.Gate[] = [
    { id: "lint", command: "npm run lint" },
    { id: "unit", command: "npm test", cwd: "pkg" },
  ];
  const runs: B.GateRun[] = [{ id: "unit", status: "pass", exit: 0, ms: 42, tail: "ok" }];
  const shared = Brief.gateEvidence("abc123", defs, runs, "Checkpoint evidence");
  assert.match(shared, /## Checkpoint evidence/);
  assert.match(shared, /"id":"unit".*"cwd":"pkg"/);
  assert.doesNotMatch(shared, /return verdict "blocked"/);

});
