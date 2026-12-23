import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
    ["", "touch rejected"],
  ];
  const ids = probes.map((_, i) => String(i));
  const assignments = ids.map(id => ({ id, exclusive: ["gpu", "db"] }));
  const input = { scopedProbes: true, worktree: join(root, "main"), backlog: { plan: { assignments } } } as unknown as Input;
  const script = {};
  const answers = probes.map(([key, command], i) => {
    mkdirSync(join(root, String(i)));
    const thread = { threadId: "worker-" + i };
    script["wave-probe-1-" + i + "-resume"] = call => {
      assert.deepEqual(call.thread, thread);
      assert.match(call.brief, i >= 4 ? /undeclared/ : i === 0 ? /"code":1/ : /"code":0/);
      return { status: "complete", work: key, remaining: [] };
    };
    return { outcome: "done" as const, thread, value: { work: key, status: "continue" as const,
      remaining: [], probe: i === 4 ? { phases: [{ command, resources: [] }, { command, resources: [key] }] } : { command, resources: key ? [key] : [] } } };
  });
  const run = harness({ name: "probes", version: 7, payload: Schema.Json, body: () =>
    runProbes({ name: "wave", ids, answers, root, local: { input, slots: 4 } }) }, {}, script, true);
  await run.run({ after: "wave-probe-1-3-resume" });
  assert.equal((await run.run()).length, 6);
  assert.ok(!existsSync(join(root, "5/rejected")));
  assert.equal(readFileSync(join(root, "3/audit"), "utf8"), "ran\n");
  assert.throws(() => readFileSync(join(root, "4/unexpected")), { code: "ENOENT" });
});

test("a serial owner can probe in the run checkout and continue without helper capacity", async t => {
  await loadWorkflow("../ralph.ts");
  const { objective } = await import("../lib/objective.ts");
  const worktree = mkdtempSync(join(tmpdir(), "ralph-serial-probe-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const input = { resourcePhases: true, worktree, ids: ["task", "other"], backlog: { plan: { assignments: [{ id: "other", exclusive: ["db"] }] } }, scopedProbes: true } as unknown as Input;
  const run = harness({ name: "serial", version: 7, payload: Schema.Json, body: () =>
    objective("owner", input, worktree, "Look at timing", 1, { brief: "", timeout: "4 hours" }) }, {}, {
    owner: { status: "continue", work: "probe timing", remaining: [],
      probe: { phases: [
        { command: "echo sample >> sample", resources: [] },
        { command: "cat sample && exit 2", resources: ["db"] },
        { command: "touch unexpected", resources: [] },
      ] } },
    "owner-probe-1-0-resume": ({ brief }) => {
      assert.match(brief, /"code":2/);
      return { status: "continue", work: "measured", remaining: [], probe: { command: "touch private", resources: [] } };
    },
    "owner-probe-2-0-resume": { status: "complete", work: "done", remaining: [] },
  });
  await run.run({ after: "owner-probe-1-0-phase-1" });
  assert.equal((await run.run()).value.status, "complete");
  assert.equal(existsSync(join(worktree, "unexpected")), false);
  assert.ok(existsSync(join(worktree, "private")));
  assert.equal(readFileSync(join(worktree, "sample"), "utf8"), "sample\n");
});

test("checkout-local probes overlap, release shared keys before resume and inherit literal project defaults", async t => {
  await loadWorkflow("../ralph.ts");
  const { runProbes } = await import("../lib/resources.ts");
  const root = mkdtempSync(join(tmpdir(), "probe-owners-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const value = "tool's $(touch injected) $HOME";
  const ids = ["a", "b", "c"];
  const assignments = ids.map(id => ({ id, exclusive: ["local:output", "service"] }));
  const input = { resourcePhases: true, scopedProbes: true, worktree: join(root, "main"),
    backlog: { plan: { assignments, probeEnv: [{ name: "PROJECT_TOOL", value }] } } } as unknown as Input;
  const commands = [
    'printf %s "$PROJECT_TOOL" > output',
    'for i in {1..200}; do test -d ../resumed && break; sleep 0.01; done; test -d ../resumed && touch output',
    'test -f ../0/output && touch done',
  ];
  const answers = commands.map((command, i) => {
    mkdirSync(join(root, String(i)));
    return { outcome: "done" as const, thread: { threadId: ids[i] }, value: {
      status: "continue" as const, remaining: [], work: "trial",
      probe: { command, resources: i === 1 ? ["local:output"] : ["local:output", "service"] },
    } };
  });
  const complete = { status: "complete", remaining: [], work: "ok" };
  const run = harness({ name: "early", version: 7, payload: Schema.Json, body: () =>
    runProbes({ name: "wave", ids, answers, root, local: { input, slots: 3 } }) }, {}, {
    "wave-probe-1-0-resume": async () => {
      assert.equal(readFileSync(join(root, "0/output"), "utf8"), value);
      mkdirSync(join(root, "resumed"));
      for (let i = 0; i < 200 && !existsSync(join(root, "2/done")); i++)
        await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(existsSync(join(root, "2/done")));
      return complete;
    },
    "wave-probe-1-1-resume": ({ brief }) => { assert.match(brief, /"code":0/); return complete; },
    "wave-probe-1-2-resume": complete,
  }, true);
  await run.run();
  assert.ok(!existsSync(join(root, "0/injected")));
});

test("extra probes require distinct successful output and stop at six across replay", async t => {
  await loadWorkflow("../ralph.ts");
  const { objective } = await import("../lib/objective.ts");
  const worktree = mkdtempSync(join(tmpdir(), "ralph-budget-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const input = { worktree, ids: ["one"], backlog: {}, adaptiveProbes: true, resourcePhases: true, scopedProbes: true } as unknown as Input;
  for (const [name, commands, last] of [
    ["failed", ["echo a", "echo b; exit 1", "echo a"], 3],
    ["repeat", ["echo a", "echo b", "false", "echo b"], 4],
    ["advance", ["echo a", "echo b", "echo c", "echo d", "echo e", "echo f"], 6],
  ] as const) {
    const request = (command: string) => ({ status: "continue", work: "trial", remaining: ["more"], probe: { command, resources: [] } });
    const script = { owner: request(commands[0]) };
    for (let i = 1; i <= last; i++) script["owner-probe-" + i + "-0-resume"] = ({ brief }) => {
      if (i < last) return request(commands[i]);
      assert.match(brief, /0 probe requests left/);
      return { status: "complete", work: "finished", remaining: [] };
    };
    const run = harness({ name, version: 7, payload: Schema.Json, body: () =>
      objective("owner", input, worktree, "investigate", 1, { brief: "", timeout: "4 hours" }) }, {}, script);
    await run.run({ after: "owner-probe-3-0" });
    assert.equal((await run.run()).value.status, "complete");
  }
});
