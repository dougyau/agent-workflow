// Run a task's metric and gates in the worktree. The workflow runs these, never the
// worker, so a pass is evidence rather than a claim.
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type { Gate, GateReport, GateRun, NewTask } from "./backlog.ts";
import { mustRun, runCommand, runShell } from "./exec.ts";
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

const runGate = async (worktree: string, gate: Gate, measureCpu = false): Promise<GateRun> => {
  const result = await runShell(gate.command, {
    cwd: inside(worktree, gate.cwd),
    timeoutMs: gate.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }, measureCpu);
  return {
    id: gate.id,
    status: result.timedOut ? "timeout" : result.code === 0 ? "pass" : result.code === null ? "error" : "fail",
    exit: result.code,
    ms: result.ms,
    ...(result.cpuMs === undefined ? {} : { cpuMs: result.cpuMs }),
    tail: `${result.stderr}\n${result.stdout}`.trim().slice(-TAIL),
  };
};

/** Acceptance starts on a clean commit. */
export async function runAcceptance(worktree: string, gates: readonly Gate[], measureCpu = false) {
  const before = await status(worktree);
  const runs: GateRun[] = [];
  for (const gate of gates) runs.push(await runGate(worktree, gate, measureCpu));
  const mutated = (await status(worktree)) !== before;
  return { passed: !mutated && runs.every((run) => run.status === "pass"), mutated, gates: runs };
}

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

const gateKey = (gate: Gate) => JSON.stringify([gate.command, gate.cwd ?? ".", gate.timeoutMs ?? DEFAULT_TIMEOUT_MS]);

// Only tracked-input, fixed-environment checks may opt in. Journal only the combined digest, never raw environment values.
async function snapshot(cwd: string) {
  const index = await mustRun("git", ["write-tree"], { cwd, timeoutMs: 60_000 });
  return createHash("sha256").update(JSON.stringify([cwd, process.env, index, await fingerprint(cwd), await dirtyState(cwd)])).digest("hex");
}

export async function checkTasks(worktree: string, tasks: readonly NewTask[], complete: boolean,
  assignments?: import("./planner.ts").Plan["assignments"], cache?: Map<string, GateRun>,
  remember?: (key: string, task: number, gate: number) => void, v7 = false) {
  const resources = tasks.map(t => assignments?.find(a => a.id === t.id)?.exclusive);
  const serial = resources.some(keys => !keys);
  const owners = new Map<string, Promise<unknown>>();
  // idle-host must drain even lock-free work and fence later commands in this batch.
  const active = new Set<Promise<unknown>>();
  function reserve<T>(keys: readonly string[], command: () => Promise<T>) {
    const exclusiveHost = v7 && keys.includes("idle-host");
    const waits = exclusiveHost ? [...active] : keys.map(k => owners.get(k));
    if (v7 && !exclusiveHost) waits.push(owners.get("idle-host"));
    const run = Promise.all(waits).then(command);
    if (v7) {
      active.add(run);
      const release = () => active.delete(run);
      run.then(release, release);
    }
    for (const key of keys) owners.set(key, run);
    return run;
  }
  const checked = new Map<string, Promise<GateRun>>();
  const reusable = cache && tasks.some((task, i) => task.gates.some(g => g.reusable && (g.resources ?? resources[i])?.length === 0));
  const before = reusable ? await snapshot(worktree) : undefined;

  const candidates = new Map<string, [number, number]>();
  const check = async (task: NewTask, i: number) => {
    const exclusive = resources[i] ?? [];
    let metric: GateReport["metric"] = null;
    if (task.metric) {
      const command = task.metric.command;
      const result = await reserve(cache && !serial ? exclusive : [],
        () => runShell(command, { cwd: worktree, timeoutMs: DEFAULT_TIMEOUT_MS }));
      metric = {
        value: result.timedOut ? null : lastNumber(result.stdout),
        timedOut: result.timedOut,
        tail: `${result.stderr}\n${result.stdout}`.trim().slice(-TAIL),
      };
    }
    const ran = complete || !task.metric;
    const gates: GateRun[] = [];
    const seen = new Set<string>();
    if (ran) for (const gate of task.gates) {
      const locks = gate.resources ?? exclusive;
      const key = gateKey(gate) + (cache ? JSON.stringify([...locks].sort()) : "");
      const share = !seen.has(key) && (cache ? gate.reusable : tasks.length > 1);
      seen.add(key);
      const prior = share && before && !locks.length && cache?.get(before + key);
      const pending = share && checked.get(key);
      const started = Date.now();
      const run = prior ? Promise.resolve(prior) : pending || reserve(cache && !serial ? locks : [], async () => {
        const waitMs = Date.now() - started;
        const result = await runGate(worktree, gate, !!cache);
        return cache ? { ...result, waitMs } : result;
      });
      if (share) checked.set(key, run);
      if (share && before && !locks.length && !prior && !pending) candidates.set(key, [i, gates.length]);
      const result = await run;
      gates.push({ ...result, id: gate.id, ...(cache && (prior || pending)
        ? { reused: true, cpuMs: 0, ms: 0, waitMs: Date.now() - started } : {}) });
    }
    return { ran, metric, gates };
  };

  // Legacy plans reserve the entire task. V6 acquires only the current command's keys.
  const runs = tasks.map((task, i) => cache && !serial ? check(task, i) :
    reserve(serial ? ["serial"] : resources[i]!, () => check(task, i)));
  // Drain all children before returning control to the integrator, even on an exception.
  const results = await Promise.allSettled(runs);
  const reports = results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  if (cache && before && before === await snapshot(worktree)) {
    for (const [key, [i, j]] of candidates) {
      const result = reports[i].gates[j];
      if (result.status === "pass") {
        if (remember) remember(before + key, i, j);
        else cache.set(before + key, result);
      }
    }
  }
  return reports;
}
