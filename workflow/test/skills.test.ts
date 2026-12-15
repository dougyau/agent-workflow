// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { test } from "node:test";
import * as B from "../lib/backlog.ts";
import * as Brief from "../lib/briefs.ts";
import * as C from "../lib/council-core.ts";

const context: Brief.Context = { specId: "s", specPath: "/specs/s.md", specText: "Do X.", branch: "ralph/s" };
const backlog = B.empty("s", "d");
const skillsOf = (brief: string) => (brief.split("## Skills")[1] ?? "").split("\n## ")[0];

test("compliance and council request their verification skills", () => {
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
