// Ralph 4. The journal remembers the current batch. A new run plans from the saved
// commits and always checks the whole branch at closure, even after cancellation.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as B from "./backlog.ts";
import { batchReview } from "./batch-review.ts";
import { compliance } from "./briefs.ts";
import { membersProblem } from "./council-core.ts";
import { localAgent } from "./delivery.ts";
import { mustRun } from "./exec.ts";
import { execute } from "./execute.ts";
import { runAcceptanceV4 } from "./gates.ts";
import { headSha, onBranch, resetToHead, status } from "./git.ts";
import { io } from "./io.ts";
import { ralphModelsV4, readModelsFile } from "./models.ts";
import { plan, nextTask, type Plan } from "./planner.ts";
import * as Progress from "./progress.ts";
import { saveRecords, restoreRecords } from "./records.ts";
import { Compliance, Json, RalphModelsV4, type PayloadV4, type Setup } from "./schemas.ts";

const { step, stop } = T3;

async function changedLines(cwd: string, base: string, head: string) {
  const stat = await mustRun("git", ["diff", "--numstat", "-z", base, head, "--"], { cwd, maxOutput: Infinity });
  return stat.split("\0").reduce((sum, row) => {
    const match = /^(\d+)\t(\d+)\t/.exec(row);
    return sum + (match ? Number(match[1]) + Number(match[2]) : 0);
  }, 0);
}

export function batches(payload: typeof PayloadV4.Type, setup: typeof Setup.Type,
  complianceGaps: (report: typeof Compliance.Type) => { gaps: string[] } | { invalid: string }) {
  return Effect.gen(function* () {
    const { repo, worktree, branch, specId, baseSha } = setup;
    const specPath = resolve(repo, payload.spec);
    const providerPrompts = payload.providerPrompts ?? true;
    const models = yield* step("models", { returns: RalphModelsV4 },
      io(async () => ralphModelsV4(await readModelsFile(), payload)));
    const review = payload.review ?? true;
    const problem = review && (membersProblem(models.review.members) ?? membersProblem(models.final.members));
    if (problem) return yield* stop(problem);
    yield* T3.title(`ralph ${specId}`);
    yield* T3.tags(["ralph"]);
    let backlog = setup.backlog as unknown as B.Backlog;
    const dir = join(worktree, ".ralph");
    const call = localAgent(dir);
    const limit = () => payload.maxCycles ?? B.cycleBudget(backlog);
    let cycle = 0;
    const notify = (name: string, event: Progress.Event) => payload.thread
      ? call(name, { thread: { threadId: payload.thread }, timeout: "10 minutes",
          brief: Progress.brief(Progress.note({ specId, specPath, branch, worktree }, cycle, limit(), event, backlog)) })
      : Effect.void;
    const save = (name: string) => step(name, { returns: Schema.Null }, io(async () => {
      await B.save(worktree, backlog);
      return null;
    }));
    const clean = async (expected: string) => {
      await onBranch(worktree, branch);
      if (await headSha(worktree) !== expected || await status(worktree)) {
        throw new Error(`Expected a clean ${branch} at ${expected}. Work preserved for inspection.`);
      }
      if (B.digest(await readFile(specPath, "utf8")) !== setup.specDigest) {
        throw new Error("Spec changed. Start a new run from this backlog to replan.");
      }
    };
    let head = yield* step("start", { returns: Schema.String }, io(async () => {
      const sha = await headSha(worktree);
      await clean(sha);
      const commits = new Set([baseSha, ...backlog.tasks.filter(t => t.status === "done").map(t => t.commit)]);
      for (const commit of commits) {
        if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error("Missing or invalid backlog commit");
        await mustRun("git", ["merge-base", "--is-ancestor", commit, sha], { cwd: worktree });
      }
      return sha;
    }));
    const decide = (name: string, reason: string, blocked = false, technical = false) => Effect.gen(function* () {
      const choices = [
        ...(!blocked ? [{ value: "retry", description: "Repeat verification on this commit" }] : []),
        ...(blocked || technical ? [{ value: "replan", description: "Send a diagnosis to the planner", requireReason: true }] : []),
        { value: "stop", description: "Stop here" },
      ];
      const title = `ralph ${specId}: ${reason.slice(0, 300)}`;
      yield* notify(name + "-notice", { kind: "waiting", question: name, title, choices: choices.map(c => c.value) });
      const answer = yield* T3.ask(name, { kind: blocked ? "blocked" : "final-incomplete", title,
        data: { reason, head }, choices, timeout: "7 days" });
      if (Option.isNone(answer) || answer.value.choice === "stop") return yield* stop(reason);
      yield* step(name + "-resume", { returns: Schema.Null }, io(async () => { await clean(head); return null; }));
      if (answer.value.choice === "retry") return "retry";
      backlog = B.addHuman(backlog, `${reason}: ${answer.value.reason}`);
      return "replan";
    });

    let schedule: Plan | undefined;
    let reason = "Plan all remaining work, keeping completed tasks.";
    let ids: string[] = [];
    let base = head;
    let thread: { threadId: string } | undefined;
    const records = join(dir, `${specId}.before`);
    const work = (prefix: string, tasks: string[], repair?: { findings: string[]; number: number }) =>
      Effect.gen(function* () {
        yield* step(prefix + "-start", { returns: Json }, io(async () => {
          await clean(head);
          return saveRecords(worktree, backlog.records ?? [], records);
        }));
        const result = yield* execute(prefix, {
          repo, worktree, branch, head, specPath, backlog, ids: tasks, cycle, providerPrompts,
          worker: models.worker, adaptive: models.adaptive, maxAttempts: payload.maxAttempts ?? 3,
          repair, thread: repair ? thread : undefined,
        });
        backlog = result.backlog;
        if (result.problem) {
          // Only discard this unsuccessful worker's edits on the exclusive worktree.
          yield* step(prefix + "-discard", { returns: Json }, io(async () => {
            if (await headSha(worktree) !== head) throw new Error("Unexpected commit. Work preserved.");
            await resetToHead(worktree, branch, head);
            return restoreRecords(worktree, records);
          }));
          reason = result.problem;
          const stalled = result.stalled && B.find(backlog, tasks[0])!.progress.stalls >= B.DECIDE_AFTER_STALLS;
          if (result.blocked || stalled) yield* decide(prefix + "-blocked", reason, true);
          return false;
        }
        head = result.head;
        thread = result.thread;
        return true;
      });

    cycles: while (cycle < limit()) {
      cycle++;
      if (!schedule || reason) {
        yield* save(`backlog-${cycle}`);
        const planned = yield* plan(cycle, setup, specPath, head, backlog, models.dispatcher, reason, providerPrompts);
        schedule = planned.plan;
        backlog = { ...planned.backlog, plan: schedule };
        yield* save(`planned-${cycle}`);
        reason = "";
      }
      const task = nextTask(backlog);
      const assignment = (id: string) => schedule!.assignments.find(a => a.id === id)!;
      if (task) {
        if (!ids.length) base = head;
        if (!(yield* work(`task-${cycle}`, [task.id]))) {
          yield* save(`failed-${cycle}`);
          if (!ids.length) continue;
        } else {
          ids.push(task.id);
          const next = nextTask(backlog);
          if (next && ids.length < 3 && !assignment(task.id).highRisk && !assignment(next.id).highRisk &&
              assignment(task.id).component === assignment(next.id).component) {
            const lines = yield* step(`lines-${cycle}`, { returns: Schema.Number }, io(() => changedLines(worktree, base, head)));
            if (lines < 500) continue;
          }
        }
      }
      const final = !nextTask(backlog);
      const council = final || ids.some(id => assignment(id).highRisk) ? models.final : models.review;
      const gates = (backlog.acceptance ?? []).filter(g => final || schedule!.checkpoints?.some(c =>
        c.gate === g.id && c.after.every(id => B.find(backlog, id)?.status === "done") && (!c.after.length || c.after.some(id => ids.includes(id)))));
      let previous: string | undefined;
      let repairs = 0;
      let retried = false;
      let gaps: string[] = [];
      for (let round = 1; ; round++) {
        const key = `${final ? "final" : "batch"}-${cycle}-${round}`;
        const accepted = (yield* step(key + "-acceptance", { returns: Json }, io(async () => {
          await clean(head);
          const report = await runAcceptanceV4(worktree, gates);
          await clean(head);
          return report;
        }))) as unknown as Awaited<ReturnType<typeof runAcceptanceV4>>;
        if (!accepted.passed) {
          const failed = accepted.gates.filter(g => g.status !== "pass");
          const describe = (g: B.GateRun) => `Acceptance ${g.id}: ${g.status} (exit ${g.exit}) ${g.tail}`;
          gaps = failed.filter(g => g.status === "fail" && g.exit !== 126 && g.exit !== 127).map(describe);
          if (!gaps.length) {
            const issue = failed.map(describe).join("\n");
            if ((yield* decide(key + "-technical", issue, false, true)) === "retry") continue;
            gaps = [`Investigate: ${issue}`];
          }
          break;
        }
        const [roundResult, report] = yield* Effect.all([
          review ? batchReview(key, {
            repo, worktree, branch, specPath, head, backlog, ids, final, providerPrompts, previous,
            base: final && !previous ? baseSha : base, members: council.members, synthesizer: council.synthesizer,
          }) : Effect.void,
          final ? call(key + "-compliance", {
            project: repo, workspace: { type: "existing_worktree", worktreePath: worktree },
            interactionMode: "plan", model: models.compliance, title: `ralph ${specId}: compliance`,
            brief: compliance({
              version: 3, specId, specPath, branch, specText: setup.specText,
              notes: B.notesOf(worktree), acceptance: { head, gates: accepted.gates },
            }, backlog, providerPrompts ? models.compliance.instanceId : undefined) +
              `\nCross-check your inventory against plan.obligations in ${B.fileOf(worktree, specId)}. Inspect required ignored outputs directly.`,
            returns: Compliance, timeout: "1 hour",
          }) : Effect.void,
        ], { concurrency: 2 });
        yield* step(key + "-verified", { returns: Schema.Null }, io(async () => { await clean(head); return null; }));
        const checked = !report ? { gaps: [] } : report.outcome === "failed"
          ? { invalid: report.reason } : complianceGaps(report.value as typeof Compliance.Type);
        if (roundResult?.verdict === "incomplete" || "invalid" in checked) {
          if (roundResult?.retryable && !retried) { retried = true; continue; }
          const issue = [roundResult?.verdict === "incomplete" && roundResult.reason, "invalid" in checked && checked.invalid];
          yield* decide(key + "-incomplete", issue.filter(Boolean).join("\n"));
          continue;
        }
        if (roundResult) backlog = B.addFollowUps(backlog, roundResult.followUps);
        if (roundResult?.verdict === "conflict") {
          reason = roundResult.reason;
          yield* decide(key + "-conflict", reason, true);
          gaps = [reason];
          break;
        }
        const fixes = roundResult?.fixes ?? [];
        if (fixes.length && !checked.gaps.length && ids.length && repairs < (payload.maxRepairs ?? 2)) {
          base = head;
          previous = fixes.join("\n");
          repairs++;
          if (yield* work(key + "-repair", ids, { findings: fixes, number: repairs })) {
            retried = false;
            continue;
          }
        }
        gaps = [...fixes, ...checked.gaps];
        if (gaps.length) break;
        yield* save(key + "-save");
        const verdict = roundResult?.verdict ?? null;
        if (final && report?.outcome === "done") {
          const result = report.value as typeof Compliance.Type;
          yield* notify("progress-end", { kind: "ended", outcome: "complete", final: {
            review: verdict, compliance: { verdict: result.verdict, fulfilled: result.obligations.filter(o => o.status === "fulfilled").length, gaps: 0 },
          } });
          return { outcome: "complete", cycles: cycle, branch, worktree, ...B.summary(backlog),
            final: { review: roundResult ?? null, compliance: result, followUps: backlog.followUps ?? [] } };
        }
        yield* notify(key + "-notice", { kind: "batch", tasks: ids, head, repairs, review: verdict ?? "off" });
        ids = [];
        continue cycles;
      }
      reason = `Resolve verified gaps in ${ids.join(", ") || "the finished branch"}. ${reason}`;
      backlog = B.recordFinalGaps(backlog, gaps);
      yield* save(`gaps-${cycle}`);
      yield* notify(`gaps-${cycle}-notice`, { kind: "final-gaps", source: reason, gaps });
      ids = [];
    }
    yield* notify("progress-end", { kind: "ended", outcome: "partial" });
    return { outcome: "partial", cycles: cycle, branch, worktree, ...B.summary(backlog) };
  });
}
