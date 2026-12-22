import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { harness, loadWorkflow } from "./harness.ts";
import { Schema } from "./shims.ts";
import type { Input } from "../lib/execute.ts";

test("Ralph serializes conflicting probes, resumes the right owner and never repeats a journaled probe", async t => {
  await loadWorkflow("../ralph.ts");
  const { runProbes } = await import("../lib/resources.ts");
  const root = mkdtempSync(join(tmpdir(), "ralph-probes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probes = [
    ["gpu", "touch started; for i in {1..200}; do test -f ../1/started && break; sleep 0.01; done; test -f ../1/started || exit 9; touch done; exit 1"],
    ["db", "touch started; for i in {1..200}; do test -f ../0/started && break; sleep 0.01; done; test -f ../0/started || exit 9; touch done"],
    ["gpu", "test -f ../0/done && touch done"],
    ["idle-host", "test -f ../1/done && test -f ../2/done && echo ran >> audit"],
    ["unknown", "touch unexpected"],
  ];
  const ids = probes.map((_, i) => String(i));
  const assignments = ids.map(id => ({ id, exclusive: ["gpu", "db"] }));
  const input = { worktree: join(root, "main"), backlog: { plan: { assignments } } } as unknown as Input;
  const script = {};
  const answers = probes.map(([key, command], i) => {
    mkdirSync(join(root, String(i)));
    const thread = { threadId: "worker-" + i };
    script["wave-probe-1-" + i + "-resume"] = call => {
      assert.deepEqual(call.thread, thread);
      assert.match(call.brief, i === 4 ? /undeclared/ : i === 0 ? /"code":1/ : /"code":0/);
      return { status: "complete", work: key, remaining: [] };
    };
    return { outcome: "done" as const, thread, value: { work: key, status: "continue" as const,
      remaining: [], probe: { command, resources: [key] } } };
  });
  const run = harness({ name: "probes", version: 7, payload: Schema.Json, body: () =>
    runProbes({ name: "wave", ids, answers, root, local: { input, slots: 4 } }) }, {}, script, true);
  await run.run({ before: "wave-probe-1-0-resume" });
  assert.equal((await run.run()).length, 5);
  assert.equal(readFileSync(join(root, "3/audit"), "utf8"), "ran\n");
  assert.throws(() => readFileSync(join(root, "4/unexpected")), { code: "ENOENT" });
});

test("a serial owner can probe in the run checkout and continue without helper capacity", async t => {
  await loadWorkflow("../ralph.ts");
  const { objective } = await import("../lib/objective.ts");
  const worktree = mkdtempSync(join(tmpdir(), "ralph-serial-probe-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const input = { worktree, ids: ["task", "other"], backlog: { plan: { assignments: [{ id: "other", exclusive: ["db"] }] } }, v7: true } as unknown as Input;
  const run = harness({ name: "serial", version: 7, payload: Schema.Json, body: () =>
    objective("owner", input, worktree, "Look at timing", 1, { brief: "", timeout: "4 hours" }) }, {}, {
    owner: { status: "continue", work: "probe timing", remaining: [],
      probe: { command: "echo sample > sample", resources: ["db"] } },
    "owner-probe-1-0-resume": { status: "complete", work: "measured", remaining: [] },
  });
  assert.equal((await run.run()).value.status, "complete");
  assert.equal(readFileSync(join(worktree, "sample"), "utf8"), "sample\n");
});
