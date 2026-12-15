// Run a task's metric and gates in the worktree. The workflow runs these, never the
// worker, so a pass is evidence rather than a claim.
import { lstat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type { Gate, GateReport, GateRun, Task } from "./backlog.ts";
import { runCommand, runShell } from "./exec.ts";
import { fingerprint, status } from "./git.ts";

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
export const runAcceptance = (worktree: string, gates: readonly Gate[]) => acceptance(worktree, gates, fingerprint);

/** v4 runs acceptance only on a clean commit. */
export const runAcceptanceV4 = (worktree: string, gates: readonly Gate[]) => acceptance(worktree, gates, status);

async function acceptance(worktree: string, gates: readonly Gate[], snapshot: typeof status) {
  const before = await snapshot(worktree);
  const runs: GateRun[] = [];
  for (const gate of gates) runs.push(await runGate(worktree, gate));
  const mutated = (await snapshot(worktree)) !== before;
  return { passed: !mutated && runs.every((run) => run.status === "pass"), mutated, gates: runs };
}

/**
 * The metric runs on every attempt. The gates run when the worker says the task is
 * complete, or when the task has no metric to measure progress by.
 */
export const runGates = async (worktree: string, task: Task, workerComplete: boolean): Promise<GateReport> => {
  const before = await fingerprint(worktree);
  const report = await checkTask(worktree, task, workerComplete);
  return { ...report, mutated: before !== await fingerprint(worktree) };
};

// Keep the original index visible to gates like git diff --check. A rewrite of a
// dirty path may leave its status unchanged, so compare its metadata as well.
export async function dirtyState(cwd: string) {
  const result = await runCommand("git", ["status", "--porcelain", "-z", "--no-renames", "-uall"],
    { cwd, timeoutMs: 60_000, maxOutput: Infinity });
  if (result.code !== 0) throw new Error(result.stderr || "git status failed");
  const state = [];
  for (const row of result.stdout.split("\0")) {
    if (!row) continue;
    const file = await lstat(resolve(cwd, row.slice(3)), { bigint: true }).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    state.push([row, file?.ctimeNs.toString(), file?.size.toString()]);
  }
  return JSON.stringify(state);
}

export const checkTask = async (
  worktree: string, task: Task, workerComplete: boolean, checked?: Map<string, GateRun>,
) => {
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
    for (const gate of task.gates) {
      // A batch repair often shares the same suite across tasks. Preserve each task's gate ID.
      const key = JSON.stringify([gate.command, gate.cwd ?? ".", gate.timeoutMs ?? DEFAULT_TIMEOUT_MS]);
      const run = checked?.get(key) ?? await runGate(worktree, gate);
      checked?.set(key, run);
      gates.push({ ...run, id: gate.id });
    }
  }
  return { ran, metric, gates };
};
