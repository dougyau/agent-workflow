import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Gate, GateRun, NewTask } from "../lib/backlog.ts";
import { checkTasks, inputKey, runAcceptance, runGate } from "../lib/gates.ts";

function scratch(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "ralph-checks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test("gate writes stay in the checkout and cannot change git metadata or a sibling via a link", async t => {
  const root = scratch(t), sibling = scratch(t);
  symlinkSync(sibling, join(root, "other"));
  writeFileSync(join(root, ".git"), "gitdir: elsewhere");
  const gate = await runGate(root, { id: "scope", command:
    'touch local && ! touch other/leak && ! echo changed > .git' });
  assert.equal(gate.status, "pass", gate.tail);
  assert.ok(existsSync(join(root, "local")));
  assert.ok(!existsSync(join(sibling, "leak")));
});

const task = (id: string, gates: Gate[]): NewTask => ({
  id, gates, title: id, goal: id, expectedResult: id, metric: null, dependsOn: [], specRefs: [id],
});

test("v7 holds a shared service for one command and releases it before a dependent probe", async t => {
  const cwd = scratch(t);
  const tasks = [
    task("a", [{ id: "start", command: "sleep 0.1; touch started" },
      { id: "probe", command: "until test -f ready; do sleep 0.02; done", timeoutMs: 4000, resources: [] }]),
    task("b", [{ id: "use", command: "test -f started && touch ready" }]),
  ];
  const reports = await checkTasks(cwd, tasks, true, tasks.map(({ id }) =>
    ({ id, component: id, highRisk: false, exclusive: ["service"] })), new Map());
  assert.deepEqual(reports.flatMap(r => r.gates.map(g => g.status)), ["pass", "pass", "pass"]);
  assert.ok(reports[1].gates[0].waitMs! > 0);
});

test("v7 reuses only successful deterministic gates for unchanged source, command and environment", async t => {
  const cwd = scratch(t);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  git("init", "-q");
  writeFileSync(join(cwd, "source"), "ok");
  git("add", "source");
  git("commit", "-qm", "base");
  const cache = new Map<string, GateRun>();
  const gate = { id: "unit", command: 'grep -qx ok source && test -z "$RALPH_TEST_FORCE_FAIL"', reusable: true };
  const run = async (change: Partial<Gate> = {}) => (await checkTasks(cwd, [task("a", [{ ...gate, ...change }])],
    true, [{ id: "a", component: "app", highRisk: false, exclusive: [] }], cache))[0].gates[0];
  const first = await run();
  assert.equal(first.status, "pass");
  assert.ok(first.cpuMs! >= 0);
  assert.equal((await run()).reused, true);
  assert.equal((await run({ timeoutMs: 5000 })).reused, undefined);
  assert.equal((await run({ reusable: false })).reused, undefined);
  assert.equal((await runAcceptance(cwd, [gate])).gates[0].reused, undefined);
  process.env.RALPH_TEST_FORCE_FAIL = "yes";
  try {
    assert.equal((await run()).status, "fail");
    assert.equal((await run()).reused, undefined);
  } finally {
    delete process.env.RALPH_TEST_FORCE_FAIL;
  }
  const scoped = { ...gate, inputs: ["source"] };
  const key = await inputKey(cwd, "HEAD", scoped);
  assert.ok(key);
  const early = [{ task: "a", key, run: first }];
  const verify = async () => (await checkTasks(cwd, [task("a", [scoped])], true,
    [{ id: "a", component: "app", highRisk: false, exclusive: ["service"] }], cache,
    undefined, early, git("write-tree").toString().trim()))[0].gates[0];
  writeFileSync(join(cwd, "peer"), "unrelated");
  git("add", "peer");
  assert.equal((await verify()).reused, true);
  writeFileSync(join(cwd, "source"), "broken");
  git("add", "source");
  assert.equal((await verify()).status, "fail");
  git("update-index", "--add", "--cacheinfo", "160000," + git("rev-parse", "HEAD").toString().trim() + ",dep");
  const tree = git("write-tree").toString().trim();
  for (const path of ["dep/**", "dep/header.h", "missing"])
    assert.equal(await inputKey(cwd, tree, { ...scoped, inputs: ["source", path] }), undefined);
  assert.equal((await run()).status, "fail");
});

test("locked reusable gates share only within a verification and with matching locks", async t => {
  const cwd = scratch(t);
  const cache = new Map<string, GateRun>();
  const tasks = ["a", "b", "c"].map(id => task(id, [{ id, command: "true", reusable: true }]));
  const assignments = tasks.map(({ id }) => ({ id, component: id, highRisk: false, exclusive: [id === "c" ? "db" : "build"] }));
  for (let i = 0; i < 2; i++) {
    const reports = await checkTasks(cwd, tasks, true, assignments, cache);
    assert.deepEqual(reports.map(r => !!r.gates[0].reused), [false, true, false]);
  }
});

test("v7 reserves an idle host between otherwise independent checks", async t => {
  const cwd = scratch(t);
  const tasks = [
    task("build", [{ id: "build", command: "sleep 0.1 && touch built" }]),
    task("time", [{ id: "time", command: "test -f built && sleep 0.1 && touch measured" }]),
    task("next", [{ id: "next", command: "test -f measured" }]),
  ];
  const reports = await checkTasks(cwd, tasks, true, tasks.map(({ id }) =>
    ({ id, component: id, highRisk: false, exclusive: id === "time" ? ["idle-host"] : [] })), new Map());
  assert.deepEqual(reports.map(r => r.gates[0].status), ["pass", "pass", "pass"]);
});

test("a released service goes to the critical path before a queued peer without crossing a quiet measurement", async () => {
  const { resourceQueue } = await import("../lib/gates.ts");
  const reserve = resourceQueue();
  const order: string[] = [];
  const enqueue = (id: string, key: string, priority: number) => reserve([key], async () => {
    order.push(id);
    if (id === "owner") throw new Error("failed check");
  }, priority);
  await Promise.all([
    assert.rejects(enqueue("owner", "db", 2), /failed check/),
    enqueue("later", "db", 2), enqueue("critical", "db", 1),
    enqueue("quiet", "idle-host", 0), enqueue("after", "db", 0),
  ]);
  assert.deepEqual(order, ["owner", "critical", "later", "quiet", "after"]);
});

test("a quiet gate rejects outside CPU work even when the command passes", async t => {
  const os = (await import("node:os")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const cwd = scratch(t);
  execFileSync("git", ["init", "-q"], { cwd });
  let sample = 0;
  const mock = t.mock.method(os, "cpus", () => [{ times: {
    user: ++sample >= 10 ? 20000 : sample >= 5 ? 10000 : 0, nice: 0, sys: 0, irq: 0,
  } }]);
  syncBuiltinESMExports();
  const old = process.env.RALPH_QUIET_CORES;
  process.env.RALPH_QUIET_CORES = "1";
  try {
    const gate = { id: "measurement", resources: ["idle-host"], command: "echo 42" };
    const noisy = await runAcceptance(cwd, [gate]);
    assert.equal(noisy.passed, false);
    assert.equal(noisy.gates[0].quiet?.retryable, true);
    assert.match(noisy.gates[0].tail, /Invalid timing/);
    const missed = await runAcceptance(cwd, [{ ...gate, command: "exit 1" }]);
    assert.equal(missed.gates[0].status, "fail");
    assert.equal(missed.gates[0].quiet?.retryable, false);
    assert.match(missed.gates[0].tail, /Invalid timing evidence .exit 1/);
    const hung = await runAcceptance(cwd, [{ ...gate, command: "sleep 2", timeoutMs: 50 }]);
    assert.equal(hung.gates[0].status, "timeout");
    assert.ok((await runAcceptance(cwd, [gate])).passed);
    const measured = { ...task("speed", []), metric: { command: "echo 42; exit 1", target: 10, unit: "ms" } };
    const [report] = await checkTasks(cwd, [measured], true,
      [{ id: "speed", component: "speed", highRisk: false, exclusive: ["idle-host"] }], new Map(), undefined, undefined, undefined, true);
    assert.equal(report.metric?.value, 42);
  } finally {
    if (old === undefined) delete process.env.RALPH_QUIET_CORES;
    else process.env.RALPH_QUIET_CORES = old;
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
