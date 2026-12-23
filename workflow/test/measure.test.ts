import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { measure, measureJournals, probeTiming } from "../lib/measure.ts";
import trace from "./ralph-v2.json" with { type: "json" };

const step = (name: string, result: object) => ({ kind: "step", name, result });
const agent = (name: string, value: object, brief?: string) => ({
  kind: "agent", name, result: { outcome: "done", value }, ...(brief ? { options: { brief } } : {}),
});
const worker = (n: number, status = "pass") => [
  agent(`worker-1-${n}`, { status: status === "pass" ? "complete" : "continue" }),
  step(`gates-1-${n}`, { ran: true, gates: [{ status }], mutated: false }),
];
const scores = { completeness: 10, correctness: 10, scope: 10 };
const first = "--- a/private\n+++ b/private\n@@ -1 +1,2 @@\n-old\n+same\n+same";
const full = (diff: string) => "```diff\n" + diff + "\n```";
function review(n: number, material = full(first), mode = "full", mutated = false) {
  const prefix = `review-1-${n}`;
  const findings = ["private claim", "discard"].map(claim => ({ claim, severity: "major" }));
  const dispositions = ["include", "discard"].map((decision, i) => ({
    decision, id: `m1-${i + 1}`, classification: "scoped-defect",
  }));
  return [
    step(prefix + "-prepare", { material, mode, reason: "Ignored digest changed" }),
    agent(prefix + "-member-1", { scores, findings }, "é"),
    agent(prefix + "-member-2", { scores, findings: [] }),
    agent(prefix + "-synthesis", { dispositions, conflict: null }),
    step(prefix + "-check", { mutated }),
  ];
}
const backlog = (count: number) => ({
  tasks: [{ id: "private", history: Array.from({ length: count }, () => ({ cycle: 1, event: "review-revise" })) }],
});
const second = "--- a/private\n+++ b/private\n@@ -1 +1,5 @@\n-old\n+old\n+same\n+same\n+same\n+same \n" +
  "--- a/other\n+++ b/other\n@@ -0,0 +1 @@\n+same";
const run = {
  version: 3 as const, runId: "private", entries: [
    step("apply-1", { ok: true, select: "private", backlog: backlog(1) }),
    ...worker(1), ...review(1, full(first), "full", true),
    step("regate-1-1", { gates: [], ran: true }), ...review(2),
    ...worker(2, "fail"), step("settle-1-2", backlog(2)), ...worker(3),
    ...review(3, `Begin patch\n${second}\nEnd patch`, "incremental"), ...review(3),
    ...worker(4), ...review(4), ...worker(5, "fail"), step("end-1", backlog(4)),
    agent("progress-1", {}, "note\n```json\n" + JSON.stringify({
      event: { kind: "task", task: { id: "private", attempts: 5, repairs: 3 } },
    }) + "\n```"),
    step("final-2-review-prepare", { material: full(first) }),
  ],
};

test("one repair spans failed gates, retries stay separate, and all post-repair prepares count", () => {
  const { runs: [result], v3 } = measureJournals([run]);
  assert.equal(result.cycles.length, 1);
  const [cycle] = result.cycles;
  assert.deepEqual(cycle.rounds.map(r => r.kind), ["initial", "technical", "postRepair", "postRepair"]);
  assert.deepEqual(cycle.gateResults, ["passed", "failed", "passed", "passed", "failed"]);
  assert.deepEqual(cycle.rounds.map(r => r.attempt), [1, 1, 3, 4]);
  assert.deepEqual(cycle.rounds[2].memberBytes, [2, null]);
  assert.deepEqual(cycle.rounds[2].patch, { kind: "comparable", repeated: 3, lines: 7, share: 3 / 7 });
  assert.equal(cycle.rounds[2].repeatedClaims, 1);
  assert.deepEqual(v3, { incremental: 1, postRepair: 2, share: 0.5, fallback: { "Ignored digest changed": 1 } });
  assert.deepEqual([cycle.progressAttempts, cycle.workers, cycle.progressRepairs, cycle.reviewRevises], [5, 5, 3, 3]);
  assert.equal(cycle.withoutReview, 1);
  assert.equal(result.repairsPerCycle, 3);
  assert.equal(result.multipleRepairShare, 1);
  assert.doesNotMatch(JSON.stringify(result), /private|same|discard/);
});

test("summary, binary, truncated and empty patches have no repetition ratio", () => {
  for (const [material, kind] of [
    ["The diff is too large to include.", "summary"], ["Diff summary (patch omitted for size):", "summary"],
    [full("Binary files a/a and b/a differ"), "nonComparable"], [full(first.slice(0, -6)), "nonComparable"],
    [full(""), "empty"], ["No verified differences between these states.", "empty"],
  ]) {
    const result = measure({ version: 2, runId: "a", entries: [...review(1), ...review(2, material)] });
    assert.deepEqual(result.cycles[0].rounds[1].patch, { kind });
  }
});

test("unconfirmed post-repair prepare stays in the denominator, missing outcomes stay unknown", () => {
  const { runs: [result], v3 } = measureJournals([{ ...run, entries: [
    ...worker(1), ...review(1), ...worker(2), step("review-1-2-prepare", { mode: "full", reason: "/private/error" }),
  ] }]);
  const [cycle] = result.cycles;
  assert.deepEqual(result.coverage, { prepares: 2, unchecked: 1, unprovenDelivery: 1, missingMemberBytes: 3 });
  assert.deepEqual(v3, { incremental: 0, postRepair: 1, share: 0, fallback: { other: 1 } });
  assert.equal(result.coveredCycles, 0);
  for (const value of [cycle.progressAttempts, cycle.progressRepairs, cycle.repairs, cycle.reviewRevises,
    cycle.withoutReview, result.repairsPerCycle, result.multipleRepairShare, cycle.rounds[1].verdict,
    cycle.rounds[1].repeatedClaims]) assert.equal(value, null);
});

test("CLI keeps runs separate and reads flattened briefs from the v2 harness without notes", t => {
  const root = mkdtempSync(join(tmpdir(), "measure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = [{ version: 2, runId: "old", entries: trace }, run].map((journal, i) => {
    const file = join(root, i + ".json");
    writeFileSync(file, JSON.stringify(journal));
    return file;
  });
  const output = execFileSync(process.execPath, ["scripts/measure.ts", ...files], { encoding: "utf8" });
  const { runs: [v2, v3] } = JSON.parse(output);
  assert.equal(v2.version, 2);
  assert.equal(v2.cycles[0].progressRepairs, null);
  assert.equal(v2.repairsPerCycle, 0);
  assert.deepEqual(v2.cycles[0].rounds[0].memberBytes, [5280, 5280]);
  assert.deepEqual(v3, measure(run));
});

test("a new selection resets comparisons and a terminal revise alone is no repair", () => {
  const result = measure({ ...run, entries: [
    ...run.entries, step("apply-2", { ok: true, select: "private", backlog: backlog(4) }),
    ...[...worker(1), ...review(1)].map(entry => ({ ...entry, name: entry.name.replace("-1-", "-2-") })),
    step("end-2", backlog(4)),
  ] });
  const [first, next] = result.cycles;
  assert.equal(first.task, next.task);
  assert.equal(next.rounds[0].kind, "initial");
  assert.equal(next.rounds[0].patch, null);
  assert.equal(next.repairs, 0);
  assert.equal(result.repairsPerCycle, 1.5);
  assert.equal(result.multipleRepairShare, 0.5);
});

test("pool v3 prepares across runs and keep v2 repairs out of the denominator", () => {
  const entries = [...worker(1), ...review(1), ...worker(2), ...review(2), step("end-1", backlog(1))];
  const { runs, v3 } = measureJournals([
    run, { version: 3, runId: "another", entries },
    { version: 2, runId: "older", entries: entries.map(entry => entry.name.endsWith("-prepare")
      ? step(entry.name, { material: full(first) }) : entry) },
  ]);
  assert.equal(runs[2].repairsPerCycle, 1);
  assert.equal(runs[2].cycles[0].rounds[1].kind, "postRepair");
  assert.deepEqual(v3, { postRepair: 3, incremental: 1, share: 1 / 3, fallback: { "Ignored digest changed": 2 } });
});

test("a halt after an incomplete repair review closes the cycle without a task outcome", () => {
  const result = measure({ ...run, entries: [
    step("apply-1", { ok: true, select: "private", backlog: backlog(0) }),
    ...worker(1), step("settle-1-1", backlog(0)), ...review(1),
    ...worker(2), step("settle-1-2", backlog(1)), ...review(2, full(first), "full", true),
    { kind: "ask", name: "review-decide-1-2", result: { value: { choice: "stop" } } },
    { kind: "step", name: "halt-1", result: null },
  ] });
  const [cycle] = result.cycles;
  assert.equal(result.coveredCycles, 1);
  assert.equal(result.repairsPerCycle, 1);
  assert.equal(result.multipleRepairShare, 0);
  assert.equal(cycle.reviewRevises, 1);
  assert.equal(cycle.withoutReview, 0);
  assert.equal(cycle.progressRepairs, null);
});

test("observed token totals require complete coverage per role and count a replay once", () => {
  const worker = { ...agent("worker-1-1", {}), totalTokens: 30 };
  const result = measure({ version: 3, runId: "run", entries: [
    worker, worker, { ...agent("wave-1-probe-1-0-resume", {}), totalTokens: 7 }, { ...agent("review-1-1-member-1", {}), totalTokens: 42 }, agent("review-1-1-member-2", {}),
  ] });
  assert.deepEqual(result.usage, [
    { role: "worker", steps: 2, known: 2, tokens: 37 },
    { role: "reviewer", steps: 2, known: 1, tokens: null },
  ]);
});

test("v6 counts recovered integrations once and excludes failed commits", () => {
  const failure = { ralphOperationFailure: "unavailable" };
  const entries = [
    { name: "task-1-integrate", result: failure },
    { name: "task-1-integrate-recovery-1", result: ["a", "b"] },
    { name: "task-1-commit", result: failure },
    { name: "task-1-commit-recovery-1", result: "sha" },
    { name: "task-2-commit", result: failure },
  ].map(entry => ({ ...entry, kind: "step" }));
  assert.equal(measure({ version: 6, runId: "run", entries }).batches?.committedTasks, 2);
});

test("dispatch delay starts at the last phase and excludes lock and quiet waits", () => {
  const name = "wave-1-probe-1-0";
  const start = "2026-01-01T00:00:00Z";
  const phase = (n: number) => ({ name: name + "-phase-" + n, startedAt: start,
    endedAt: "2026-01-01T00:00:0" + n + "Z",
    result: { value: { waitMs: 100, ms: 400, quiet: { waitedMs: 500 } } } });
  assert.deepEqual(probeTiming([phase(2), phase(1), { name: name + "-resume", startedAt: "2026-01-01T00:00:05Z" }]),
    { phases: 2, measured: 2, queueMs: 200, quietWaitMs: 1000, executionMs: 800, resumes: 1,
      dispatchMs: 3000, maxDispatchMs: 3000 });
});
