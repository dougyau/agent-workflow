// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { test } from "node:test";
import * as C from "../lib/council-core.ts";

const skillsOf = (brief: string) => (brief.split("## Skills")[1] ?? "").split("\n## ")[0];

test("standalone council requests its verification skills", () => {

  const target = { kind: "diff" as const, reference: "r", base: "HEAD" };
  const member = skillsOf(C.memberBrief({ members: 2, target, material: "m", brief: "b" }));
  assert.match(member, /`ponytail:ponytail-review` in Claude, `\$ponytail:ponytail-review` in Codex/);
  assert.match(member, /verify-behavior: mode review-diff/);
  const synthesis = skillsOf(C.synthesisBrief({ target, material: "m", brief: "b", reports: [], findings: [] }));
  assert.match(synthesis, /scope-discipline/);
  assert.doesNotMatch(synthesis, /ponytail/);
});
