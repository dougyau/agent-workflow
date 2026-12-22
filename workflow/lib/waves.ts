// V5 workers edit private trees. Only the journaled integrator touches the run branch.
import { mkdir, mkdtemp, stat, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as B from "./backlog.ts";
import { localAgent } from "./delivery.ts";
import { mustRun, runCommand } from "./exec.ts";
import { instructions, type Input } from "./execute.ts";
import { headSha, status } from "./git.ts";
import { io } from "./io.ts";
import { covers, type Plan } from "./planner.ts";
import { changedLinks, prepareModules } from "./submodules.ts";
import { checkoutSlot, releaseSlot, copyEvidence } from "./pool.ts";
import { objective } from "./objective.ts";
import { capacity, diskSlots } from "./quota.ts";
import { Json, WorkerResult } from "./schemas.ts";

export function readyTasks(backlog: B.Backlog, plan: Plan, excluded: Set<string>, serial: Set<string>) {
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
      const reason = a.highRisk ? "high risk" : serial.has(t.id) ? "retry" :
        plan.visual?.some(scene => scene.tasks.includes(t.id)) ? "visual" :
        a.serialReason || (!a.writes && (!a.parallel || t.metric) ? "legacy serial" : "");
      return { ...a, reason, parallel: !reason };
    });
}

type Assignment = Plan["assignments"][number];

export function conflicts(a: Assignment, b: Assignment) {
  if (!a.writes || !b.writes) return a.component === b.component;
  const clashes = (writes: readonly string[], other: Assignment) => writes.some(w =>
    [...other.writes!, ...other.reads!].some(path => covers(w, path) || covers(path, w)));
  return clashes(a.writes, b) || clashes(b.writes, a);
}

export function waveCandidates(ready: ReturnType<typeof readyTasks>, room: number, reviewing: Assignment[] = []) {
  const selected: Assignment[] = [];
  const skipped: Record<string, string> = {};
  for (const task of ready) {
    // Preserve the prefix chosen by journaled plans without resource declarations.
    if (!task.writes && task.reason) break;
    const conflict = selected.find(other => conflicts(task, other)) ??
      reviewing.find(other => task.writes && conflicts(task, other));
    if (task.reason) skipped[task.id] = task.reason;
    else if (conflict) skipped[task.id] = "conflict with " + conflict.id;
    else if (selected.length >= room) skipped[task.id] = "batch limit";
    else selected.push(task);
  }
  return { candidates: selected.map(t => t.id), skipped };
}

export type Wave = { evidence?: { cwd: string; paths: readonly string[] }[]; head: string; tree: string; ids: string[]; reports: B.WorkerResult[]; serial: string[]; escalated: string[] };

const git = (cwd: string, ...args: string[]) =>
  mustRun("git", args, { cwd, timeoutMs: 120_000, maxOutput: Infinity });

export function prepareWave(name: string, input: Input, candidates: string[], overlap: boolean, plan: Plan, report: (capacity: number, ids: string[], attempted?: string[]) => void) {
  return Effect.gen(function* () {
    const { worktree, head, worker, backlog } = input;
    const limit = yield* (input.step ?? T3.step)(name + "-capacity", { returns: Schema.Number },
      io(() => capacity(worktree, worker.instanceId, input.pool ? 6 : 3)));
    if (input.pool) {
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
      return () => Effect.gen(function* () {
        const answers = yield* Effect.all(ids.map((id, i) => Effect.gen(function* () {
          const cwd = join(root, String(i));
          const key = name + "-worker-" + (i + 1);
          const assignment = plan.assignments.find(a => a.id === id)!;
          const setup = setups[i];
          if (setup.outcome === "failed") return { outcome: "done" as const,
            value: { status: "gaps" as const, remaining: [], work: "Checkout failed: " + setup.reason } };
          const owner = { ...input, ids: [id] };
          const brief = instructions(owner, [B.find(backlog, id)!]) + `
Work only inside ${cwd}. Read notes and prior evidence from ${worktree}. Use local builds, probes and experiments.
Do not mutate submodules, use shared services or perform competing measurements. Ralph runs shared gates.
Only write these paths: ${JSON.stringify(assignment.writes)}. Publish ignored evidence: ${JSON.stringify(assignment.evidence ?? [])}.
Return gaps for work needing the main checkout. Finish all processes before returning.`;
          const spare = Math.max(0, slots - ids.length);
          const budget = 1 + Math.floor(spare / ids.length) + Number(i < spare % ids.length);
          return yield* objective(key, owner, cwd, brief, budget, {
            project: input.repo, workspace: { type: "existing_worktree", worktreePath: cwd },
            runtimeMode: "full-access", title: `ralph ${backlog.specId}: ${id}`, model: worker,
            brief, returns: WorkerResult, timeout: overlap ? "15 minutes" : "4 hours",
          });
        })), { concurrency: slots });
        return { name, worktree, root, head, ids, answers, persistent: true };
      });
    }
    const ids = candidates.slice(0, Math.max(0, limit - Number(overlap)));
    const enough = ids.length >= (overlap ? 1 : 2);
    report(limit, enough ? ids : []);
    if (!enough) return undefined;
    const root = yield* T3.step(name + "-root", { returns: Schema.String }, io(async () => {
      const dir = join(worktree, ".ralph", "worktrees");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return mkdtemp(join(dir, name + "-"));
    }));
    const failure = yield* T3.step(name + "-trees", { returns: Schema.NullOr(Schema.String) }, io(async () => {
      // No workers launch until this step is durable. Rebuild interrupted checkouts in place.
      for (const i of ids.keys()) {
        const cwd = join(root, String(i));
        if (await stat(cwd).catch(() => null)) await git(worktree, "worktree", "remove", "--force", cwd);
        await git(worktree, "-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", "worktree", "add", "--force", "--detach", cwd, head);
        const required = plan.assignments.find(a => a.id === ids[i])?.submodules ?? [];
        try {
          await prepareModules(worktree, cwd, required, input.repo);
        } catch (error) {
          return "Retry serially after submodule setup failed: " + String(error).slice(0, 600);
        }
      }
      return null;
    }));
    if (failure) return { name, worktree, root, head, ids,
      answers: ids.map(() => ({ outcome: "done" as const, value: { status: "gaps" as const, work: failure, remaining: [] } })) };
    const answers = yield* Effect.all(ids.map((id, i) => {
      const cwd = join(root, String(i));
      const assignment = plan.assignments.find(a => a.id === id)!;
      return localAgent(join(worktree, ".ralph"))(name + "-worker-" + (i + 1), {
        project: input.repo, workspace: { type: "existing_worktree", worktreePath: cwd },
        runtimeMode: "full-access", title: `ralph ${backlog.specId}: ${id}`, model: worker,
        brief: instructions({ ...input, ids: [id] }, [B.find(backlog, id)!]) + `
Edit only tracked source or new source files inside ${cwd}. This is an isolated implementation.
${assignment.writes ? "Stay within these writes or return gaps: " + JSON.stringify(assignment.writes) : ""}
Treat submodules as read-only. Return gaps for any required gitlink or .gitmodules changes.
Read notes and context from ${worktree} only. Do not run builds, benchmarks or shared checks.
Ralph runs all gates after integration. If local outputs are needed, return gaps for serial work.`,
        returns: WorkerResult, timeout: overlap ? "15 minutes" : "4 hours",
      });
    }), { concurrency: ids.length });
    return { name, worktree, root, head, ids, answers };
  });
}

export type Prepared = {
  persistent?: boolean; name: string; worktree: string; root: string; head: string; ids: string[];
  answers: readonly ({ outcome: "done"; value: B.WorkerResult } | { outcome: "failed"; reason: string })[];
};

export function combine({ name, worktree, root, head, ids, answers, persistent }: Prepared, plan: Plan, step = T3.step) {
  return Effect.gen(function* () {
    const wave = (yield* step(name + "-combine", { returns: Json }, io(async () => {
      const result: Wave = { head, tree: "", ids: [], reports: [], serial: [], escalated: [] };
      if (persistent && !answers.some(a => a.outcome === "done" && a.value.status === "complete")) {
        result.serial = ids.filter((_, i) => !name.endsWith("-ahead") || answers[i].outcome !== "failed");
        result.escalated = ids.filter((_, i) => answers[i].outcome === "done" && answers[i].value.status === "escalate");
        return result;
      }
      const index = ["GIT_INDEX_FILE=" + join(root, "index"), "git"];
      const opts = { cwd: worktree, timeoutMs: 120_000 };
      await mustRun("env", [...index, "read-tree", head], opts);
      const touched = new Set<string>();
      for (const [i, id] of ids.entries()) {
        const cwd = join(root, String(i));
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
        const patch = join(root, i + ".patch");
        await git(cwd, "diff", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--output=" + patch, head);
        const { writes, evidence } = plan.assignments.find(a => a.id === id)!;
        if (persistent && evidence?.length) {
          try {
            await copyEvidence(cwd, worktree, evidence, false, true);
          } catch {
            result.serial.push(id);
            continue;
          }
        }
        if ((!files.length && !(persistent && evidence?.length)) || files.some(f => touched.has(f) || writes && !writes.some(w => covers(w, f))) ||
            files.length && (await runCommand("env", [...index, "apply", "--cached", patch], opts)).code !== 0) {
          result.serial.push(id);
          continue;
        }
        files.forEach(f => touched.add(f));
        if (persistent && evidence?.length) (result.evidence ??= []).push({ cwd, paths: evidence });
        result.ids.push(id);
        result.reports.push(report);
      }
      result.tree = await mustRun("env", [...index, "write-tree"], opts);
      return result;
    }))) as unknown as Wave;
    if (persistent) return wave;
    yield* T3.step(name + "-release", { returns: Schema.Null }, io(async () => {
      for (const i of ids.keys()) {
        const cwd = join(root, String(i));
        await releaseSlot(worktree, cwd);
      }
      await rm(root, { recursive: true, force: true });
      // Older v5 journals put roots beside the run checkout. Never remove that parent.
      if (dirname(root) === join(worktree, ".ralph", "worktrees")) {
        await rmdir(dirname(root)).catch(error => {
          if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
        });
      }
      return null;
    }));
    return wave;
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
