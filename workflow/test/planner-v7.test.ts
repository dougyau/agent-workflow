import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setupTestEnv } from "./fake-cli.ts";
import { harness, loadWorkflow } from "./harness.ts";

test("v7 reuses a first-cycle delta and improves a serial plan without changing gates or evidence", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "planner-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  setupTestEnv(t, root);
  const repo = join(root, "repo"), worktree = join(root, "linked");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "base");
  git("worktree", "add", "-q", "-b", "work", worktree);
  mkdirSync(join(worktree, ".codegraph"));
  writeFileSync(join(repo, "spec.md"), "A and B");
  const workflow = await loadWorkflow("../ralph.ts", 7);
  const input = { repo, worktree, spec: "spec.md" };
  const ids = ["a", "b"];
  const acceptance = [{ id: "proof", command: "test -f notes/a.md && test -f notes/b.md" }];
  const write = (plan: object) => {
    writeFileSync(join(worktree, ".ralph/spec.plan.json"), JSON.stringify(plan));
    return { summary: "done" };
  };
  const first = harness(workflow, input, {
    "planner-1": ({ brief }) => {
      assert.match(brief, /codegraph_explore/);
      return write({
        changes: ids.map(id => ({ kind: "add", reason: id, task: { id, title: id, goal: id, expectedResult: id,
          specRefs: [id], gates: [{ id, command: "test -f notes/" + id + ".md" }], metric: null, dependsOn: [] } })),
        acceptance, reason: "A and B", visual: [], records: ["notes/**/*.md"],
        obligations: [{ requirement: "A and B", source: "spec", tasks: ids }],
        probeEnv: [{ name: "TOOL_VERSION", value: "stable" }],
        assignments: ids.map(id => ({ id, component: id, highRisk: false, ...(id === "a" ? { serialReason: "evidence" } : {}),
          writes: [], reads: [], exclusive: [], evidence: ["notes/" + id + ".md"] })),
      });
    },
  });
  first.journal.set("planner-1-capacity", 1);
  await first.run({ after: "planned-1" });
  writeFileSync(join(worktree, ".ralph/notes.md"), "Keep both notes");
  const run = harness(workflow, input, {
    "planner-1": () => write({ delta: true, changes: [], reason: "Preserve both notes" }),
    "planner-1-optimize": () => ({ updates: ids.map(id => ({ id, reason: "local evidence",
      reads: [], writes: [], serialReason: null })) }),
  });
  run.journal.set("planner-1-capacity", 2);
  await run.run({ after: "planned-1" });
  const backlog = JSON.parse(readFileSync(join(worktree, ".ralph/spec.backlog.json"), "utf8"));
  assert.deepEqual(backlog.acceptance, acceptance);
  assert.deepEqual(backlog.plan.probeEnv, [{ name: "TOOL_VERSION", value: "stable" }]);
  assert.deepEqual(backlog.plan.assignments.map(a => [a.serialReason, a.writes]), [[undefined, ["notes/a.md"]], [undefined, ["notes/b.md"]]]);
});
