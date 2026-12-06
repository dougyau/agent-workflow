// Run a task's metric and gates in the worktree. The workflow runs these, never the
// worker, so a pass is evidence rather than a claim.
import { relative, resolve } from "node:path";
import type { Gate, GateReport, GateRun, Task } from "./backlog.ts";
import { runShell } from "./exec.ts";
import { fingerprint } from "./git.ts";

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const TAIL = 2000;

const inside = (root: string, dir: string | undefined) => {
  const full = resolve(root, dir ?? ".");
  const rel = relative(root, full);
  if (rel.startsWith("..") || resolve(rel) === rel) throw new Error(`gate cwd ${dir} leaves the worktree`);
  return full;
};

const lastNumber = (stdout: string) => {
  const line = stdout.trim().split("\n").filter((text) => text.trim() !== "").at(-1);
  const value = line === undefined ? Number.NaN : Number(line.trim());
  return Number.isFinite(value) ? value : null;
};

const runGate = async (worktree: string, gate: Gate): Promise<GateRun> => {
  const result = await runShell(gate.command, {
    cwd: inside(worktree, gate.cwd),
    timeoutMs: gate.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  return {
    id: gate.id,
    status: result.timedOut ? "timeout" : result.code === 0 ? "pass" : result.code === null ? "error" : "fail",
    exit: result.code,
    ms: result.ms,
    tail: `${result.stderr}\n${result.stdout}`.trim().slice(-TAIL),
  };
};

/** The final phase's acceptance commands, on the finished branch. */
export const runAcceptance = async (worktree: string, gates: ReadonlyArray<Gate>) => {
  const before = await fingerprint(worktree);
  const runs: GateRun[] = [];
  for (const gate of gates) runs.push(await runGate(worktree, gate));
  const mutated = (await fingerprint(worktree)) !== before;
  return { passed: !mutated && runs.every((run) => run.status === "pass"), mutated, gates: runs };
};

/**
 * The metric runs on every attempt. The gates run when the worker says the task is
 * complete, or when the task has no metric to measure progress by.
 */
export const runGates = async (worktree: string, task: Task, workerComplete: boolean): Promise<GateReport> => {
  const before = await fingerprint(worktree);
  let metric: GateReport["metric"] = null;
  if (task.metric) {
    const result = await runShell(task.metric.command, { cwd: worktree, timeoutMs: DEFAULT_TIMEOUT_MS });
    metric = {
      value: result.timedOut ? null : lastNumber(result.stdout),
      timedOut: result.timedOut,
      tail: `${result.stderr}\n${result.stdout}`.trim().slice(-TAIL),
    };
  }
  const ran = workerComplete || !task.metric;
  const gates: GateRun[] = [];
  if (ran) {
    for (const gate of task.gates) gates.push(await runGate(worktree, gate));
  }
  const after = await fingerprint(worktree);
  return { ran, metric, gates, mutated: before !== after };
};
