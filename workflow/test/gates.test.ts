import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Gate, GateRun, NewTask } from "../lib/backlog.ts";
import { checkTasks, runAcceptance } from "../lib/gates.ts";

function scratch(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "ralph-checks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

const task = (id: string, gates: Gate[]): NewTask => ({
  id, gates, title: id, goal: id, expectedResult: id, metric: null, dependsOn: [], specRefs: [id],
});

test("v6 holds a shared service for one command and releases it before a dependent probe", async t => {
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

test("v6 reuses only successful deterministic gates for unchanged source, command and environment", async t => {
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
  writeFileSync(join(cwd, "source"), "broken");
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
    ({ id, component: id, highRisk: false, exclusive: id === "time" ? ["idle-host"] : [] })), new Map(), undefined, true);
  assert.deepEqual(reports.map(r => r.gates[0].status), ["pass", "pass", "pass"]);
});
