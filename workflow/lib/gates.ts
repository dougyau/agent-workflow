// Run a task's metric and gates in the worktree. The workflow runs these, never the
// worker, so a pass is evidence rather than a claim.
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type { Gate, GateReport, GateRun, NewTask } from "./backlog.ts";
import { mustRun, quietShell, runCommand, runShell } from "./exec.ts";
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

export const runGate = async (worktree: string, gate: Gate, measureCpu = false, quiet = gate.resources?.includes("idle-host")): Promise<GateRun> => {
  const result = await (quiet ? quietShell : runShell)(gate.command, {
    cwd: inside(worktree, gate.cwd), checkout: worktree,
    timeoutMs: gate.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }, measureCpu);
  return {
    id: gate.id,
    ...(result.quiet ? { quiet: result.quiet } : {}),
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

export type EarlyGate = { task: string; key: string; run: GateRun };

export async function inputKey(cwd: string, tree: string, gate: Gate) {
  const paths = gate.inputs!.map(p => ":(literal)" + p.replace(/\/\*\*$/, ""));
  const entries = await mustRun("git", ["ls-tree", "-rz", "--full-tree", tree, "--", ...paths],
    { cwd, timeoutMs: 60_000, maxOutput: Infinity });
  // A gitlink or symlink says nothing about the files available through it in this checkout.
  const rows = entries.split("\0").filter(Boolean);
  if (rows.some(row => !row.startsWith("100"))) return;
  const files = rows.map(row => row.slice(row.indexOf("\t") + 1));
  if (gate.inputs!.some(p => p.endsWith("/**") ? !files.some(f => f.startsWith(p.slice(0, -2))) : !files.includes(p))) return;
  return createHash("sha256").update(JSON.stringify([gate, process.env, entries])).digest("hex");
}

export function resourceQueue() {
  type Key = string | symbol;
  const held = new Set<Key>();
  const waiting: { keys: readonly Key[]; priority: number; start: () => void }[] = [];
  let active = 0;
  function dispatch() {
    if (held.has("idle-host")) return;
    // A quiet measurement fences later arrivals, including lock-free commands.
    const fence = waiting.findIndex(item => item.keys.includes("idle-host"));
    if (fence === 0 && active) return;
    const ready = waiting.slice(0, fence < 0 ? waiting.length : Math.max(1, fence));
    for (const item of ready.sort((a, b) => a.priority - b.priority)) {
      if (item.keys.some(key => held.has(key))) continue;
      waiting.splice(waiting.indexOf(item), 1);
      for (const key of item.keys) held.add(key);
      active++;
      queueMicrotask(item.start);
    }
  }
  return function reserve<T>(keys: readonly Key[], command: () => Promise<T>, priority = 0) {
    return new Promise<T>((resolve, reject) => {
      waiting.push({ keys, priority, start: async () => {
        try { resolve(await command()); } catch (error) { reject(error); }
        finally {
          active--;
          for (const key of keys) held.delete(key);
          dispatch();
        }
      } });
      dispatch();
    });
  };
}

export async function checkTasks(worktree: string, tasks: readonly NewTask[], complete: boolean,
  assignments?: import("./planner.ts").Plan["assignments"], cache = new Map<string, GateRun>(),
  remember?: (key: string, task: number, gate: number) => void, early?: EarlyGate[], tree?: string, monitor = false,
  reserve = resourceQueue()) {
  const resources = tasks.map(t => assignments?.find(a => a.id === t.id)?.exclusive);
  const serial = resources.some(keys => !keys);
  const checked = new Map<string, Promise<GateRun>>();
  const reusable = tasks.some((task, i) => task.gates.some(g => g.reusable && !g.inputs && (g.resources ?? resources[i])?.length === 0));
  const before = reusable ? await snapshot(worktree) : undefined;

  const candidates = new Map<string, [number, number]>();
  const check = async (task: NewTask, i: number) => {
    const exclusive = resources[i] ?? [];
    let metric: GateReport["metric"] = null;
    if (task.metric) {
      const command = task.metric.command;
      const result = await reserve(!serial ? exclusive : [],
        () => (monitor && exclusive.includes("idle-host") ? quietShell : runShell)(command, { cwd: worktree, timeoutMs: DEFAULT_TIMEOUT_MS }), i);
      metric = {
        ...(result.quiet && result.quiet.retryable !== undefined && !result.timedOut ? { invalidTiming: true, retryable: !!result.quiet.retryable } : {}),
        value: result.timedOut || result.quiet?.retryable !== undefined || result.quiet && result.code === null ? null : lastNumber(result.stdout),
        timedOut: result.timedOut,
        tail: `${result.stderr}\n${result.stdout}`.trim().slice(-TAIL),
      };
    }
    const ran = complete || !task.metric;
    const gates: GateRun[] = [];
    const seen = new Set<string>();
    if (ran) for (const gate of task.gates) {
      const locks = gate.resources ?? exclusive;
      const key = gateKey(gate) + JSON.stringify([...locks].sort()) + (gate.inputs ? JSON.stringify(gate.inputs) : "");
      const share = !locks.includes("idle-host") && !seen.has(key) && gate.reusable;
      seen.add(key);
      const proof = early?.find(e => e.task === task.id && e.run.id === gate.id);
      const verified = share && proof && tree && gate.inputs?.length && proof.key === await inputKey(worktree, tree, gate) ? proof.run : undefined;
      const cacheable = share && !gate.inputs && before && !locks.length;
      const prior = verified ?? (cacheable && cache.get(before + key));
      const pending = share && checked.get(key);
      const started = Date.now();
      const run = prior ? Promise.resolve(prior) : pending || reserve(!serial ? locks : [], async () => {
        const waitMs = Date.now() - started;
        const result = await runGate(worktree, gate, true, monitor && locks.includes("idle-host"));
        return { ...result, waitMs };
      }, i);
      if (share) checked.set(key, run);
      if (cacheable && !prior && !pending) candidates.set(key, [i, gates.length]);
      const result = await run;
      gates.push({ ...result, id: gate.id, ...((prior || pending)
        ? { reused: true, cpuMs: 0, ms: 0, waitMs: Date.now() - started } : {}) });
    }
    return { ran, metric, gates };
  };

  const runs = tasks.map((task, i) => !serial ? check(task, i) :
    reserve(["serial"], () => check(task, i)));
  // Drain all children before returning control to the integrator, even on an exception.
  const results = await Promise.allSettled(runs);
  const reports = results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  if (before && before === await snapshot(worktree)) {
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
