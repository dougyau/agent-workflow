import { covers, validResource } from "./planner.ts";
import { join } from "node:path";
import { activeProcess, localAgent, unsafeRetry } from "./delivery.ts";
import type { Input } from "./execute.ts";
import { probeBrief, probeKeys, runProbes } from "./resources.ts";
import { WorkerRequest, WorkerResult } from "./schemas.ts";

// The owner yields its permit before helpers start. Only Ralph launches children.
export function objective(name: string, input: Input, cwd: string, brief: string, limit: number,
  options: Parameters<typeof T3.agent.try>[1]) {
  return Effect.gen(function* () {
    const call = localAgent(join(input.worktree, ".ralph"), T3.agent.try, input.step);
    const owner = input.agent ? localAgent(join(input.worktree, ".ralph"), input.agent, input.step) : call;
    const returns = WorkerRequest;
    const first = yield* owner(name, { ...options, returns, brief: brief + probeBrief(probeKeys(input), input.backlog.plan?.probeEnv, input.adaptiveProbes) + (limit > 1 ?
      `\nYou own the full objective. If it saves time, return status continue with helpers (up to ${limit - 1}
independent {goal,writes} requests). Use [] for read-only and disjoint subsets of assigned writes for edits.
Stop all commands before yielding. Ralph waits for them and resumes you to verify and consolidate.` : "") });
    const finish = (answer: typeof first) => Effect.gen(function* () {
      if (cwd === input.worktree && answer.outcome === "done" && answer.value.probe) {
        const probes = runProbes({ name, ids: [...input.ids], answers: [answer], root: cwd, local: { input, slots: 1, reserve: input.reserve } });
        const safe = answer.value.status === "continue" && !activeProcess([answer.value.work, ...answer.value.remaining, answer.value.handoff].join("\n"));
        const resumed = yield* (safe && input.withPeers ? input.withPeers(probes) : probes);
        if (resumed) return resumed[0];
      }
      return answer;
    });
    if (first.outcome !== "done" || first.value.status !== "continue" || !first.value.helpers?.length ||
        first.value.probe || limit <= 1) return yield* finish(first);
    const report = JSON.stringify([first.value.work, first.value.remaining, first.value.handoff]);
    if (activeProcess(report)) {
      if (!input.confirmIdle) return { outcome: "failed" as const, reason: "Process still running before delegation" };
      yield* input.confirmIdle(name + "-before-helpers-idle", report);
    }
    const allowed = input.backlog.plan?.assignments.filter(a => input.ids.includes(a.id)).flatMap(a => a.writes ?? []) ?? [];
    const claimed: string[] = [];
    const requests = first.value.helpers.slice(0, limit - 1).filter(({ writes }) => {
      if (writes.some(w => !validResource(w) || !allowed.some(p => covers(p, w)) ||
          claimed.some(p => covers(p, w) || covers(w, p)))) return false;
      claimed.push(...writes);
      return true;
    });
    if (input.metrics) input.metrics.helpers += requests.length;
    const results = yield* Effect.all(requests.map(({ goal, writes }, i) => call(name + "-helper-" + i, {
      project: input.repo, workspace: { type: "existing_worktree", worktreePath: cwd },
      runtimeMode: "full-access", ...(writes.length ? {} : { interactionMode: "plan" as const }), model: input.worker, title: "Ralph helper: " + goal.slice(0, 80),
      brief: `Work only on this delegated part: ${goal}. Parent objective and restrictions follow. No recursion,
commits, branch or workflow changes, shared commands, intensive builds, benchmarks or background processes. Other agents share the checkout.
Preserve peers' edits. ${writes.length ? "Only edit " + JSON.stringify(writes) : "Read only."}\n${brief}`,
      returns: WorkerResult, timeout: options.timeout,
    })), { concurrency: limit });
    const ambiguous: string[] = [];
    for (const r of results) {
      if (r.outcome === "failed") {
        if (unsafeRetry(r.reason)) return r;
        continue;
      }
      const message = JSON.stringify(r.value);
      if (!activeProcess(message)) continue;
      if (r.value.status !== "complete") return { outcome: "failed" as const, reason: "Helper may still be running" };
      ambiguous.push(message);
    }
    if (ambiguous.length) {
      if (!input.confirmIdle) return { outcome: "failed" as const, reason: "Helper may still be running" };
      yield* input.confirmIdle(name + "-helpers-idle", ambiguous.join("\n"));
    }
    const consolidated = yield* call(name + "-consolidate", { thread: first.thread, returns: WorkerRequest, timeout: options.timeout,
      brief: "Verify helper work, finish outstanding scope yourself and report the whole objective. No further delegation. Results: " +
        JSON.stringify(results.map((r, i) => ({ goal: requests[i].goal, result: r.outcome === "done" ? r.value : r.reason }))) +
        " Complete any requested goals absent from these results yourself." });
    return yield* finish(consolidated);
  });
}
