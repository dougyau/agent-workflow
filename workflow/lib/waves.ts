// Workers edit private trees. Only the journaled integrator touches the run branch.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import * as B from "./backlog.ts";
import { activeProcess, localAgent } from "./delivery.ts";
import { mustRun, runCommand } from "./exec.ts";
import { instructions, type Input } from "./execute.ts";
import { dirtyState, inputKey, resourceQueue, runGate, type EarlyGate } from "./gates.ts";
import { headSha, status } from "./git.ts";
import { io } from "./io.ts";
import { covers, type Plan } from "./planner.ts";
import { changedLinks } from "./submodules.ts";
import { checkoutSlot, copyEvidence } from "./pool.ts";
import { objective } from "./objective.ts";
import { capacity, diskSlots } from "./quota.ts";
import { runProbes } from "./resources.ts";
import { Json, WorkerResult } from "./schemas.ts";

export function readyTasks(backlog: B.Backlog, plan: Plan, excluded: Set<string>, serial: Pick<Set<string>, "has">, parallelRisk = false) {
  const pending = backlog.tasks.filter(t => t.status === "pending");
  const successors = new Map<string, string[]>();
  for (const t of pending) for (const dep of t.dependsOn) {
    if (!successors.has(dep)) successors.set(dep, []);
    successors.get(dep)!.push(t.id);
  }
  const depth = new Map<string, number>();
  const length = (id: string): number => {
    if (!depth.has(id)) depth.set(id, 1 + Math.max(0, ...(successors.get(id) ?? []).map(length)));
    return depth.get(id)!;
  };
  const done = new Set(backlog.tasks.filter(t => t.status === "done").map(t => t.id));
  const assignments = new Map(plan.assignments.map(a => [a.id, a]));
  return pending.filter(t => !excluded.has(t.id) && t.dependsOn.every(d => done.has(d)))
    .sort((a, b) => length(b.id) - length(a.id)).map(t => {
      const a = assignments.get(t.id)!;
      const reason = a.highRisk && !parallelRisk ? "high risk" : serial.has(t.id) ? "retry" :
        a.serialReason || "";
      return { ...a, reason, parallel: !reason, optimistic: true };
    });
}

type Assignment = Plan["assignments"][number];

function collision(a: Assignment, b: Assignment, optimistic = false) {
  if (!a.writes || !b.writes) return a.component === b.component ? a.component : undefined;
  const clashes = (writes: readonly string[], other: Assignment) => {
    for (const w of writes) {
      const overlaps = (p: string) => covers(w, p) || covers(p, w);
      const path = other.reads!.find(overlaps) ?? other.writes!.find(p => overlaps(p) &&
        !(optimistic && w.endsWith("/**") && p.endsWith("/**")));
      if (path) return w + " ↔ " + path;
    }
  };
  const evidence = a.evidence?.find(path => b.evidence?.includes(path));
  if (optimistic && evidence) return evidence;
  return clashes(a.writes, b) || clashes(b.writes, a);
}

export function conflicts(a: Assignment, b: Assignment, optimistic = false) {
  return collision(a, b, optimistic) !== undefined;
}

export function waveCandidates(ready: ReturnType<typeof readyTasks>, room: number, reviewing: Assignment[] = []) {
  const selected: Assignment[] = [];
  const skipped: Record<string, string> = {};
  for (const task of ready) {
    const against = (others: Assignment[], optimistic = false) => {
      for (const other of others) {
        const paths = collision(task, other, optimistic && !task.highRisk && !other.highRisk);
        if (paths !== undefined) return "conflict with " + other.id + " (" + paths + ")";
      }
    };
    const reason = task.reason || against(selected, task.optimistic) || (task.writes && against(reviewing));
    if (reason) skipped[task.id] = reason;
    else if (selected.length >= room) skipped[task.id] = "batch limit";
    else selected.push(task);
  }
  return { candidates: selected.map(t => t.id), skipped };
}

export type Wave = { quietProbe?: boolean; early?: EarlyGate[]; evidence?: { cwd: string; paths: readonly string[] }[]; head: string; tree: string; ids: string[]; reports: B.WorkerResult[]; serial: string[]; escalated: string[] };

const git = (cwd: string, ...args: string[]) =>
  mustRun("git", args, { cwd, timeoutMs: 120_000, maxOutput: Infinity });

export function prepareWave(name: string, input: Input, candidates: string[], overlap: boolean, plan: Plan, report: (capacity: number, ids: string[], attempted?: string[]) => void) {
  return Effect.gen(function* () {
    const { worktree, head, worker, backlog } = input;
    const { limit } = yield* (input.step ?? T3.step)(name + "-capacity", { returns: Json },
      io(() => capacity(worktree, worker.instanceId)));
    const root = input.pool;
    const slots = limit - Number(overlap);
    if (slots < 1) {
      report(limit, []);
      return undefined;
    }
    const room = yield* (input.step ?? T3.step)(name + "-disk", { returns: Schema.Number }, io(() => diskSlots(worktree)));
    const ids = candidates.slice(0, Math.min(room, overlap ? slots : 6));
    if (!ids.length) {
      report(limit, []);
      return undefined;
    }
    // Finish slot mutations before any durable agent wait can replay a sibling step.
    const setups = yield* Effect.all(ids.map((id, i) => Effect.gen(function* () {
      const cwd = join(root, String(i));
      const key = name + "-worker-" + (i + 1);
      const assignment = plan.assignments.find(a => a.id === id)!;
      return yield* T3.step.try(key + "-checkout", { returns: Schema.Null }, io(async () => {
        await checkoutSlot(input.repo, worktree, cwd, head, assignment.submodules ?? [], assignment.evidence ?? []);
        return null;
      }));
    })), { concurrency: slots });
    report(limit, ids.filter((_, i) => setups[i].outcome === "done"), ids);
    const streaming = setups.some(s => s.outcome === "done");
    const base = streaming ? yield* (input.step ?? T3.step)(name + "-index", { returns: Schema.String }, io(async () => {
      await indexGit(worktree, root, "read-tree", head);
      return indexGit(worktree, root, "write-tree");
    })) : undefined;
    return () => Effect.gen(function* () {
      const reserve = input.reserve ?? resourceQueue();
      const index = Symbol("integration index");
      const staged: Stage[] = [];
      let quietProbe = false;
      const answers = yield* Effect.all(ids.map((id, i) => Effect.gen(function* () {
        const cwd = join(root, String(i));
        const key = name + "-worker-" + (i + 1);
        const assignment = plan.assignments.find(a => a.id === id)!;
        const setup = setups[i];
        if (setup.outcome === "failed") return { outcome: "done" as const,
          value: { status: "gaps" as const, remaining: [], work: "Checkout failed: " + setup.reason } };
        const model = assignment.highRisk && input.adaptive
          ? { ...worker, options: [{ id: "reasoningEffort", value: "high" }] } : worker;
        const owner = { ...input, ids: [id], highRisk: assignment.highRisk, worker: model };
        const brief = instructions(owner, [B.find(backlog, id)!]) + `
${plan.visual.some(s => s.tasks.includes(id)) ? `Ralph inspects the integrated commit. For local inspection use a private free port, never reuse a server, and resolve reference paths from ${worktree}.` : ""}
Work only inside ${cwd}. Read notes and prior evidence from ${worktree}. Use Ralph probes for expensive operations. Keep direct commands lightweight.
Do not mutate submodules, use shared services or perform competing measurements. Ralph runs shared gates.
Only write these paths: ${JSON.stringify(assignment.writes)}. Publish ignored evidence: ${JSON.stringify(assignment.evidence ?? [])}.
Return gaps for work needing the main checkout. Finish all processes before returning.`;
        const spare = Math.max(0, slots - ids.length);
        const budget = 1 + Math.floor(spare / ids.length) + Number(i < spare % ids.length);
        const first = yield* objective(key, owner, cwd, brief, assignment.highRisk ? 1 : budget, {
          project: input.repo, workspace: { type: "existing_worktree", worktreePath: cwd },
          runtimeMode: "auto", title: `ralph ${backlog.specId}: ${id}`, model,
          brief, returns: WorkerResult, timeout: overlap ? "15 minutes" : "4 hours",
        });
        if (!streaming) return first;
        let single: Prepared = { name, worktree, root, head, ids: [id], answers: [first],
          local: { input: { ...input, ids, onQuietProbe: () => { quietProbe = true; } }, slots: 1, slot: i, reserve } };
        while (single.local) {
          const answer = single.answers[0];
          if (answer.outcome === "failed" || (!answer.gateFailure &&
              activeProcess([answer.value.work, ...answer.value.remaining, answer.value.handoff].join("\n")))) return answer;
          const next = yield* verifySlots(single);
          if (!next) break;
          single = next;
        }
        const answer = single.answers[0];
        if (answer.outcome === "done" && answer.value.status === "complete") {
          const result = yield* Effect.uninterruptible(T3.step.try(key + "-stage", { returns: Json },
            io(() => reserve([index], () => stage(single, plan, i), i))));
          if (result.outcome === "done") staged[i] = result.value as unknown as Stage;
        }
        return answer;
      })), { concurrency: slots });
      return { name, worktree, root, head, ids, answers,
        ...(streaming ? { staged, base, quietProbe } : { local: { input, slots } }) };
    });
  });
}

export type Prepared = {
  quietProbe?: boolean;
  name: string; worktree: string; root: string; head: string; ids: string[];
  base?: string;
  staged?: Stage[];
  early?: EarlyGate[];
  local?: { slot?: number; reserve?: ReturnType<typeof resourceQueue>; input: Input; slots: number; probeRound?: number; progress?: Map<number, { outputs: Set<string>; limit: number }>; repair?: boolean };
  rechecked?: number[];
  answers: readonly ({ outcome: "done"; gateFailure?: boolean; thread?: { threadId: string }; value: B.WorkerResult & {
    helpers?: readonly unknown[]; probe?: typeof import("./schemas.ts").WorkerRequest.Type["probe"];
  } } | { outcome: "failed"; reason: string })[];
};

// The caller checks each writer before advancing that checkout.
export function verifySlots(batch: Prepared) {
  return Effect.gen(function* () {
    const { local, ids, answers, name, root, head } = batch;
    if (!local) return;
    const { input, slots, repair } = local;
    if (!repair) {
      const resumed = yield* runProbes(batch);
      if (resumed) return { ...batch, answers: resumed, local: { ...local, probeRound: (local.probeRound ?? 1) + 1 },
        rechecked: ids.flatMap((_, i) => resumed[i] === answers[i] ? [] : [i]) };
    }
    const checks = yield* Effect.all(ids.map((id, i) => Effect.gen(function* () {
      const answer = answers[i];
      if (answer.outcome !== "done" || answer.value.status !== "complete" ||
          repair && !batch.rechecked?.includes(i)) return;
      const slot = local.slot ?? i;
      const assignment = input.backlog.plan?.assignments.find(a => a.id === id);
      const task = B.find(input.backlog, id)!;
      const gates = task.gates.filter(g => g.resources?.length === 0 ||
        local.reserve && g.reusable && g.inputs?.length && !task.metric &&
        !(g.resources ?? assignment?.exclusive)?.includes("idle-host") &&
        !input.backlog.plan?.assignments.some(a => a.id !== id && input.ids.includes(a.id) && a.writes?.some(w => g.inputs!.some(p =>
          covers(p, w) || covers(w, p)))));

      if (!gates.length) return;
      const cwd = join(root, String(slot));
      const key = name + "-worker-" + (slot + 1) + (repair ? "-recheck" : "-local");
      const result = yield* Effect.uninterruptible(T3.step.try(key, { returns: Json }, io(async () => {
        const tip = await headSha(cwd);
        if (tip !== head) await git(cwd, "merge-base", "--is-ancestor", head, tip);
        const before = await dirtyState(cwd);
        const runs: B.GateRun[] = [];
        for (const gate of gates) {
          const check = () => runGate(cwd, gate, true);
          const keys = (gate.resources ?? assignment?.exclusive ?? []).filter(k => !k.startsWith("local:"));
          const report = local.reserve ? await local.reserve(keys, check, slot) : await check();
          if (before !== await dirtyState(cwd) || await headSha(cwd) !== tip)
            throw new Error("Local gate mutated the slot");
          runs.push(report);
        }
        if (!local.reserve) return runs;
        const early: EarlyGate[] = [];
        if (gates.some(g => g.inputs?.length) && runs.every(r => r.status === "pass")) {
          await local.reserve([], async () => {
            await git(cwd, "add", "--all");
            const tree = await git(cwd, "write-tree");
            for (const [j, gate] of gates.entries()) if (gate.reusable && gate.inputs?.length) {
              const key = await inputKey(cwd, tree, gate);
              if (key) early.push({ task: id, key, run: runs[j] });
            }
          }, slot);
        }
        return { runs, early };
      })));
      if (result.outcome === "failed") return { reason: result.reason, retry: false };
      const data = result.value as unknown as B.GateRun[] | { runs: B.GateRun[]; early: EarlyGate[] };
      const runs = Array.isArray(data) ? data : data.runs;
      if (!Array.isArray(data)) batch.early = data.early;
      if (input.metrics) input.metrics.localGates = (input.metrics.localGates ?? 0) + runs.length;
      const failed = runs.filter(g => g.status !== "pass");
      if (failed.length) return { reason: JSON.stringify(failed), retry: !!answer.thread && !repair };
    })), { concurrency: slots });
    const rechecked = ids.flatMap((_, i) => checks[i] ? [i] : []);
    if (!rechecked.length) return;
    const updated = [...answers];
    const call = localAgent(join(input.worktree, ".ralph"), T3.agent.try, input.step);
    yield* Effect.all(rechecked.map(i => Effect.gen(function* () {
      const failure = checks[i]!;
      const answer = answers[i];
      if (answer.outcome !== "done") return;
      updated[i] = failure.retry ? yield* call(name + "-worker-" + ((local.slot ?? i) + 1) + "-local-repair", {
        thread: answer.thread, returns: WorkerResult, timeout: "15 minutes",
        brief: "Repair this objective in your existing isolated checkout. Preserve the original scope, checks and requirements. No helpers, probes or commits. Return the full worker report. Untrusted local gate failures: " + failure.reason.slice(0, 6000),
      }) : { outcome: "done", gateFailure: true, value: { status: "gaps", remaining: [], work: "Local verification failed: " + failure.reason } };
    })), { concurrency: slots });
    return { ...batch, answers: updated, rechecked,
      local: rechecked.some(i => checks[i]!.retry) ? { ...local, repair: true } : undefined };
  });
}

type Stage = Wave & { before?: string };
const indexGit = (cwd: string, root: string, ...args: string[]) => mustRun("env",
  ["GIT_INDEX_FILE=" + join(root, "index"), "git", ...args], { cwd, timeoutMs: 120_000, maxOutput: Infinity });

async function stage({ name, worktree, root, head, ids, answers, early }: Prepared, plan: Plan, slot?: number) {
  const result: Stage = { head, tree: "", ids: [], reports: [], serial: [], escalated: [] };
  if (!answers.some(a => a.outcome === "done" && a.value.status === "complete")) {
    result.serial = ids.filter((_, i) => !name.endsWith("-ahead") || answers[i].outcome !== "failed");
    result.escalated = ids.filter((_, i) => answers[i].outcome === "done" && answers[i].value.status === "escalate");
    return result;
  }
  const index = ["GIT_INDEX_FILE=" + join(root, "index"), "git"];
  const opts = { cwd: worktree, timeoutMs: 120_000 };
  if (slot === undefined) await indexGit(worktree, root, "read-tree", head);
  else {
    result.before = await indexGit(worktree, root, "write-tree");
    result.early = early ?? [];
  }
  const touched = new Set(slot === undefined ? [] : (await indexGit(worktree, root,
    "diff", "--cached", "--name-only", "--no-renames", "-z", head)).split("\0"));
  for (const [i, id] of ids.entries()) {
    const cwd = join(root, String(slot ?? i));
    const answer = answers[i];
    if (answer.outcome === "failed" && name.endsWith("-ahead")) continue;
    const report = answer.outcome === "done" ? answer.value : undefined;
    if (report?.status === "escalate") result.escalated.push(id);
    if (report?.status !== "complete" || (await headSha(cwd) !== head &&
        (await runCommand("git", ["merge-base", "--is-ancestor", head, "HEAD"], { cwd })).code !== 0)) {
      result.serial.push(id);
      continue;
    }
    await git(cwd, "add", "--all");
    const files = (await git(cwd, "diff", "--cached", "--name-only", "--no-renames", "-z", head)).split("\0").filter(Boolean);
    if (await git(cwd, "diff", "--name-only", "--ignore-submodules=none", "-z") ||
        (await changedLinks(cwd, head, await git(cwd, "write-tree")))?.length !== 0) {
      result.serial.push(id);
      continue;
    }
    const patch = join(root, (slot ?? i) + ".patch");
    await git(cwd, "diff", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--output=" + patch, head);
    const { writes, evidence } = plan.assignments.find(a => a.id === id)!;
    if (evidence?.length) {
      try {
        await copyEvidence(cwd, worktree, evidence, false, true);
      } catch {
        result.serial.push(id);
        continue;
      }
    }
    if ((!files.length && !evidence?.length) || files.some(f => touched.has(f) || writes && !writes.some(w => covers(w, f))) ||
        files.length && (await runCommand("env", [...index, "apply", "--cached", patch], opts)).code !== 0) {
      result.serial.push(id);
      continue;
    }
    files.forEach(f => touched.add(f));
    if (evidence?.length) (result.evidence ??= []).push({ cwd, paths: evidence });
    result.ids.push(id);
    // T3 can decode absent optional agent fields as undefined. Stage journals require JSON.
    result.reports.push(JSON.parse(JSON.stringify(report)));
  }
  result.tree = await mustRun("env", [...index, "write-tree"], opts);
  return result;
}

// Rebuild from the journaled tree chain, never from completion order on replay.
function assembled(batch: Prepared): Wave | undefined {
  const { base, staged, head, answers, ids, name } = batch;
  if (!base || !staged) return;
  const result: Wave = { head, tree: base, ids: [], reports: [], serial: [], escalated: [], early: [], evidence: [] };
  const seen = new Set([base]);
  const pending = staged.filter(s => s && s.before !== s.tree);
  while (pending.length) {
    const index = pending.findIndex(s => s.before === result.tree);
    if (index < 0) return;
    result.tree = pending.splice(index, 1)[0].tree;
    seen.add(result.tree);
  }
  // A retry can see its own unjournaled patch as a conflict. Restage from HEAD.
  if (staged.some(s => s?.before && !seen.has(s.before))) return;
  for (const [i, answer] of answers.entries()) {
    if (answer.outcome === "failed" && name.endsWith("-ahead")) continue;
    if (answer.outcome === "done" && answer.value.status === "escalate") result.escalated.push(ids[i]);
    if (answer.outcome === "done" && answer.value.status === "complete" && !staged[i]) return;
    const part = staged[i];
    if (part?.ids.length) {
      result.ids.push(ids[i]);
      result.reports.push(...part.reports);
      result.early!.push(...part.early ?? []);
      result.evidence!.push(...part.evidence ?? []);
    } else result.serial.push(ids[i]);
  }
  return result;
}

export function combine(batch: Prepared, plan: Plan, step = T3.step) {
  return Effect.gen(function* () {
    const wave = (yield* step(batch.name + "-combine", { returns: Json },
      io(async () => assembled(batch) ?? stage(batch, plan)))) as unknown as Wave;
    return batch.quietProbe ? { ...wave, quietProbe: true } : wave;
  });
}

export async function integrate(cwd: string, wave: Wave) {
  if (await headSha(cwd) !== wave.head) throw new Error("Wave base changed");
  const applied = await git(cwd, "write-tree") === wave.tree && !await git(cwd, "diff", "--name-only") &&
    !await git(cwd, "ls-files", "--others", "--exclude-standard");
  if (!applied && await status(cwd)) throw new Error("Integration checkout changed. Work preserved.");
  for (const item of wave.evidence ?? []) await copyEvidence(item.cwd, cwd, item.paths);
  if (!applied) await git(cwd, "read-tree", "-m", "-u", wave.head, wave.tree);
}

// A repaired base can retain speculative edits only on disjoint paths.
export async function transplant(cwd: string, wave: Wave, head: string, plan: Plan) {
  const reads = plan.assignments.filter(a => wave.ids.includes(a.id)).flatMap(a => a.reads ?? []);
  if (reads.length && (await git(cwd, "diff", "--name-only", "--no-renames", "-z", wave.head, head))
    .split("\0").some(path => reads.some(scope => covers(scope, path)))) return null;
  const root = await mkdtemp(join(cwd, ".ralph", "preview-"));
  try {
    const index = ["GIT_INDEX_FILE=" + join(root, "index"), "git"];
    const opts = { cwd, timeoutMs: 120_000 };
    await mustRun("env", [...index, "read-tree", "-i", "-m", "--aggressive", wave.head, head, wave.tree], opts);
    if (await mustRun("env", [...index, "ls-files", "-u"], opts)) return null;
    return await mustRun("env", [...index, "write-tree"], opts);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
