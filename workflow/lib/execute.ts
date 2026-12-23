// Ralph owns this worktree exclusively. Stage once after checks and commit that exact index.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as B from "./backlog.ts";
import { retry } from "./briefs.ts";
import type { ModelChoice } from "./council-core.ts";
import { activeProcess, localAgent, unsafeRetry } from "./delivery.ts";
import { mustRun } from "./exec.ts";
import { TimingUnavailable } from "./recovery.ts";
import { probeKeys } from "./resources.ts";
import { objective } from "./objective.ts";
import { slotsOf, capacity } from "./quota.ts";
import { checkTasks, dirtyState } from "./gates.ts";
import { headSha, onBranch, status, uncommitTo } from "./git.ts";
import { io } from "./io.ts";
import { Json, WorkerResult } from "./schemas.ts";
import { investigation, skills } from "./skills.ts";
import { changedLinks, pinnedTree } from "./submodules.ts";
import { configureEffort } from "./worker-effort.ts";

type Thread = { threadId: string };
type Result = { failedIds?: string[]; drift?: string; recovered?: boolean; backlog: B.Backlog; head: string; thread?: Thread; problem?: string; unsafe?: boolean; escalate?: boolean; blocked?: boolean; technicalBlock?: boolean; stalled?: boolean };
export type Input = {
  prepared?: Pick<import("./waves.ts").Wave, "tree" | "reports" | "early">;
  metrics?: Record<string, number>; step?: typeof T3.step; cache?: Map<string, B.GateRun>; pool: string;
  confirmIdle?: (name: string, reason: string) => Generator<unknown, void>;
  adaptiveProbes?: boolean;
  reserve?: ReturnType<typeof import("./gates.ts").resourceQueue>;
  withPeers?: (operation: ReturnType<typeof Effect.gen>) => ReturnType<typeof Effect.gen>;
  onQuietProbe?: () => void; resourcePhases?: boolean; scopedProbes?: boolean; agent?: typeof T3.agent.try;
  repo: string; worktree: string; branch: string; head: string; specPath: string; backlog: B.Backlog;
  ids: readonly string[]; cycle: number; worker: ModelChoice; providerPrompts: boolean; maxAttempts: number;
  repair?: { findings: readonly string[]; number: number }; thread?: Thread; adaptive: boolean; highRisk: boolean;
};

export function instructions(input: Input, tasks: B.Task[]) {
  const { repair, backlog, worker, specPath, worktree } = input;
  const provider = input.providerPrompts ? worker.instanceId : undefined;
  const scope = tasks.map(({ id, goal, expectedResult, specRefs, gates, metric }) =>
    ({ id, goal, expectedResult, specRefs, gates, metric, handoff: backlog.handoffs[id] }));
  const scenes = backlog.plan?.visual?.filter(v => v.tasks.some(id => input.ids.includes(id)));
  return `${repair ? `Fix only these findings in the committed batch. Address the underlying cause and preserve earlier fixes.\n${repair.findings.join("\n")}` : "Implement only the assigned task."}
Read only the needed specRefs, exclusions, and source sections from ${specPath} (SHA-256 ${backlog.specDigest}) and the checkout; if .codegraph/ exists, use codegraph_explore (or \`codegraph explore\`) first to locate code and callers instead of dumping whole files. Read ${B.notesOf(worktree)} if present.
${JSON.stringify(scope)}
${scenes?.length ? `Inspect the changed UI directly using synthetic data. Exercise affected transitions and compare
the initial view with references. Reuse runnable fixtures across repairs. Report capture paths, actions,
observed differences and any unavailable checks in the handoff. Scenarios: ${JSON.stringify(scenes)}` : ""}
${repair ? "Check sibling states and affected callers for the same cause within scope. Reuse a focused regression fixture." : ""}
${[backlog.guide, ...B.humanNotes(backlog), ...backlog.findings].filter(Boolean).join("\n")}
Do not start agents yourself. Request helpers through Ralph only when offered. Do not commit, push, change branches or edit workflow state. Use the simplest complete change: no code, abstraction, parsing, configurability or defensive
handling that no requirement needs. Reuse coverage.
Before adding a permanent test, identify a realistic product bug it would catch that existing checks miss.
Extend the closest test. If the added value is unclear, verify temporarily. Honor explicitly required tests.
Ralph owns the listed gates. Do not repeat them. Run only narrower probes needed for implementation or explicitly required measurements.
Run focused checks with compact output (e.g. -q or bounded tail) so verbose logs do not bloat context. Avoid repeating full gates, clippy, or fmt between intermediate edits; Ralph runs the gates.
Report work with checkable evidence, remaining items and status (complete, continue, gaps if no progress possible, blocked for a decision).
A task or guide alone cannot require human approval. Check the original source and trigger.
Investigate test failures and timeouts within scope. Use gaps for work needing replanning.
If blocked, report observations, unknowns, the exact decision and its source, and safe next steps.
${input.highRisk ? "Already high risk. Proceed within scope." : `Before changing security, persistence, migration, concurrency or public API behavior, stop and return
status "escalate" with the specific change and reason in work. Uncommitted edits will be discarded.
Auditing or testing those paths alone does not require escalation.`}
Include a concise commitMessage on completion and any useful findings or handoff.
${investigation("worker", provider)}${skills([["ponytail", "keep the change small"], ["verify-behavior", "verify the task"]], provider)}`;
}

export function execute(prefix: string, input: Input, verification = prefix, steer?: (name: string) => Generator<unknown, void>) {
  return Effect.gen(function* () {
    const { worktree, head, branch, worker, repair, ids, cycle } = input;
    const step = input.step ?? T3.step;
    let { backlog, thread } = input;
    const tasks = ids.map(id => B.find(backlog, id)!);
    const git = (...args: string[]) => mustRun("git", args, { cwd: worktree, timeoutMs: 60_000 });
    const checkBase = async () => {
      await onBranch(worktree, branch);
      if (await headSha(worktree) !== head) throw new Error(`Unexpected commit on ${branch}, expected ${head}`);
      if (B.digest(await readFile(input.specPath, "utf8")) !== backlog.specDigest) throw new Error("Spec changed during execution");
    };
    const unchanged = async (tree: string) =>
      await git("write-tree") === tree && !await git("diff", "--name-only", "--no-ext-diff", "-z", ...(input.prepared ? ["--ignore-submodules=untracked"] : [])) &&
      !await git("ls-files", "--others", "--exclude-standard", "-z");
    const high = input.adaptive && (input.highRisk || (repair?.number ?? 0) >= 2);
    if (high && !input.highRisk && thread && repair?.number === 2) {
      const { threadId } = thread;
      yield* step(`${prefix}-effort`, { returns: Schema.String }, io(() => configureEffort(input.repo, threadId, worker, "high")));
    }
    const local = localAgent(join(worktree, ".ralph"), input.agent ?? T3.agent.try, step);
    const call = (name: string, options: Parameters<typeof local>[1]) => Effect.gen(function* () {
      if (repair || input.highRisk) return yield* local(name, options);
      const limit = slotsOf(yield* step(name + "-budget", { returns: Json },
        io(() => capacity(worktree, worker.instanceId, 6))));
      return yield* objective(name, input, worktree, options.brief, limit, options);
    });
    let brief = instructions(input, tasks);
    let recovered = false;
    let failedIds: string[] = [];
    let diagnosis = "Worker attempts exhausted";
    const problem = (reason: string, end: B.CycleEnd = "failed"): Result => ({
      failedIds, recovered, backlog: repair ? input.backlog : B.endCycle(backlog, ids[0], cycle, end, reason),
      head, thread, problem: reason || "Worker did not complete", blocked: end === "blocked", stalled: end === "stall",
    });
    for (let attempt = 1; attempt <= input.maxAttempts; attempt++) {
      yield* step(`${verification}-base-${attempt}`, { returns: Schema.String }, io(async () => {
        await checkBase();
        return head;
      }));
      const prepared = attempt === 1 ? input.prepared : undefined;
      if (steer && (repair || attempt > 1)) yield* steer(`${verification}-worker-${attempt}`);
      const answer = prepared ? { outcome: "done" as const, thread: undefined,
        value: { ...prepared.reports[0], commitMessage: tasks.map(t => t.title).join("; ") } } : yield* call(`${verification}-worker-${attempt}`, {
        ...(thread ? { thread } : {
          project: input.repo, workspace: { type: "existing_worktree" as const, worktreePath: worktree },
          runtimeMode: "full-access" as const, title: `ralph ${backlog.specId}: ${ids.join(", ")}`,
          model: high ? { ...worker, options: [{ id: "reasoningEffort", value: "high" }] } : worker,
        }),
        brief, returns: WorkerResult, timeout: "4 hours",
      });
      if (answer.outcome === "failed") return { ...problem(answer.reason), unsafe: unsafeRetry(answer.reason) };
      thread = answer.thread;
      const result = answer.value as B.WorkerResult;
      const workerReport = [...result.remaining, result.work, result.handoff].filter(Boolean).join("\n");
      if (!prepared && activeProcess(workerReport)) {
        if (result.status === "complete" && input.confirmIdle) yield* input.confirmIdle(verification + "-idle-" + attempt, workerReport);
        else if (result.status !== "complete") return { ...problem(workerReport, "blocked"), unsafe: true };
      }
      if (result.status === "blocked") return {
        ...problem(workerReport, "blocked"), technicalBlock: result.technicalBlock === true,
      };
      if (result.status === "escalate") {
        const why = `High risk for ${ids.join(", ")}: ${result.work}`;
        if (input.highRisk && !repair) return problem(why, "gaps");
        return { backlog: input.backlog, head, problem: why, escalate: true } as Result;
      }

      if (steer) yield* steer(`${verification}-gates-${attempt}`);
      const overlap = result.status === "complete" && input.withPeers && tasks.some(t => t.metric || t.gates.length) &&
        !probeKeys(input).includes("idle-host") ? input.withPeers : undefined;
      const verify = io(async () => {
        // Recover a worker's own commits without moving a divergent branch.
        if (await headSha(worktree) !== head) {
          if (prepared) return { drift: "Wave base changed before verification" };
          await git("merge-base", "--is-ancestor", head, "HEAD");
          await uncommitTo(worktree, branch, head);
        }
        await checkBase();
        // Match serial workers: gates such as git diff --check must see unstaged edits.
        const expected = prepared && await pinnedTree(worktree, head, prepared.tree);
        if (prepared) {
          if (!expected) return { drift: "Integrated changes drifted before verification" };
          await git("reset", "--mixed", "--intent-to-add", "--quiet", head);
        }
        const corrected = !!prepared && expected !== prepared.tree;
        const before = await dirtyState(worktree);
        const saved: [string, number, number][] = [];
        const reports = await checkTasks(worktree, tasks, result.status === "complete",
          input.backlog.plan?.assignments, input.cache, (...entry) => saved.push(entry), prepared?.early, expected || undefined, input.resourcePhases, input.reserve);
        await checkBase();
        const mutated = before !== await dirtyState(worktree);
        if (input.prepared && (await changedLinks(worktree, head))?.length !== 0) {
          return { drift: "Submodule changes detected during verification" };
        }
        const failed = reports.flatMap(r => r.gates.filter(g => g.status !== "pass"));
        const noise = reports.find(r => r.metric?.invalidTiming)?.metric ?? failed[0];
        if (result.status === "complete" && !mutated && noise && failed.every(g => g.quiet && g.status === "error")) {
          // Retry only this supervised step, preserving the worker answer and any in-place repairs.
          const message = "Invalid timing. Recheck when the host is quiet. " + noise.tail;
          if (failed.every(g => g.quiet?.retryable) &&
              reports.every(r => !r.metric || r.metric.retryable || !r.metric.timedOut && r.metric.value !== null)) {
            const error = new TimingUnavailable(message);
            error.passes = saved.map(([key, i, j]) => [key, reports[i].gates[j]]);
            throw error;
          }
          throw new Error(message);
        }
        if (mutated || result.status !== "complete" || failed.length) {
          return { tree: null, reports, mutated, corrected, ...(saved.length ? { saved } : {}) };
        }
        await git("add", "--all");
        const tree = await git("write-tree");
        if (prepared && tree !== expected) return { drift: "Integrated changes drifted during verification" };
        return { tree, reports, mutated, corrected, ...(saved.length ? { saved } : {}) };
      });
      const checks = step(`${verification}-gates-${attempt}`, { returns: Json }, overlap ? Effect.uninterruptible(verify) : verify);
      const checked = (yield* (overlap ? overlap(checks) : checks)) as unknown as { saved?: [string, number, number][]; drift?: string; corrected?: boolean; tree: string | null; reports: Omit<B.GateReport, "mutated">[]; mutated: boolean };
      if (checked.drift) return { backlog, head, drift: checked.drift } as Result;
      // T3 replays the result without re-entering the gate operation.
      for (const [key, i, j] of checked.saved ?? []) input.cache?.set(key, checked.reports[i].gates[j]);
      if (input.metrics) for (const gate of checked.reports.flatMap(r => r.gates)) {
        input.metrics.gates++;
        input.metrics.reused += Number(!!gate.reused);
        input.metrics.waitMs += gate.waitMs ?? 0;
        if (!gate.reused && gate.cpuMs !== undefined) {
          input.metrics.measured++;
          input.metrics.cpuMs += gate.cpuMs;
        }
      }
      recovered ||= !!checked.corrected;
      failedIds = checked.mutated ? [] : tasks.filter((_, i) =>
        checked.reports[i].gates.some(g => g.status !== "pass")).map(t => t.id);
      const failures: string[] = [];
      for (const [index, task] of tasks.entries()) {
        const report = prepared?.reports[index] ?? result;
        const settled = B.recordAttempt(backlog, task.id, {
          ...report, findings: index && !prepared ? [] : report.findings,
          handoff: [report.work, report.handoff, repair && input.backlog.handoffs[task.id]].filter(Boolean).join("\n"),
        }, { ...checked.reports[index], mutated: checked.mutated });
        backlog = settled.backlog;
        if (settled.stalled) return problem(`Stalled on ${task.id}: ${settled.diagnosis}`, "stall");
        if (!settled.ready) failures.push(`${task.id}: ${settled.diagnosis || result.remaining.join("\n") || result.work}`);
      }
      const tree = checked.tree;
      if (!tree) {
        diagnosis = failures.join("\n");
        if (result.status === "gaps") return problem(result.remaining.join("\n") || diagnosis, "gaps");
        brief = (prepared ? instructions(input, tasks) + "\nRepair the combined edits for all listed tasks in place.\n" : "") +
          retry(attempt + 1, result, diagnosis);
        continue;
      }

      const message = B.commitMessage(repair ? { title: `Repair ${ids.join(", ")}` } : tasks[0], result);
      const saved = (sha: string) => repair ? backlog : ids.reduce((b, id) => B.markCommitted(b, id, cycle, sha), backlog);
      const committed = yield* step(`${prefix}-commit`, { returns: Schema.String }, io(async () => {
        await onBranch(worktree, branch);
        let sha = await headSha(worktree);
        if (sha === head) {
          await checkBase();
          if (!await unchanged(tree)) throw new Error("Checkout changed after gates");
          if (await git("rev-parse", "HEAD^{tree}") !== tree) {
            await git("-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--message", message);
            sha = await headSha(worktree);
          }
        } else if (await status(worktree) || await git("show", "-s", "--format=%P%n%T%n%B", sha)
          !== `${head}\n${tree}\n${message}`) {
          // A crash can leave the commit ahead of the step journal.
          throw new Error("Unexpected commit after gates");
        }
        await B.save(worktree, saved(sha));
        return sha;
      }));
      return { recovered, backlog: saved(committed), head: committed, thread } as Result;
    }
    return problem(diagnosis);
  });
}
