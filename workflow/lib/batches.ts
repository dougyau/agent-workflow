// The journal remembers the current batch. A new run plans from the saved
// commits and always checks the whole branch at closure, even after cancellation.
import { mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as B from "./backlog.ts";
import { inbox, type Command } from "./comm.ts";
import { assess } from "./batch-review.ts";
import { gateEvidence } from "./briefs.ts";
import { activeProcess, localAgent, unsafeRetry } from "./delivery.ts";
import { mustRun } from "./exec.ts";
import { execute, type Input } from "./execute.ts";
import { backoff, supervisedStep, supported } from "./recovery.ts";
import { releasePool } from "./pool.ts";
import { verifySlots, combine, conflicts, integrate, prepareWave, readyTasks, waveCandidates, transplant, type Prepared, type Wave } from "./waves.ts";
import { resourceQueue, runAcceptance } from "./gates.ts";
import { headSha, onBranch, resetToHead, status } from "./git.ts";
import { io } from "./io.ts";
import { ralphModels, readModelsFile } from "./models.ts";
import { plan, nextTask, type Plan } from "./planner.ts";
import * as Progress from "./progress.ts";
import { inspectVisual, observations, verifyCaptures, type Evidence } from "./visual.ts";
import { saveRecords, restoreRecords, reviewState } from "./records.ts";
import { Json, RalphModels, SupervisorReply, type RalphPayload, type Setup } from "./schemas.ts";

const { stop } = T3;

export function batches(payload: typeof RalphPayload.Type, setup: typeof Setup.Type, step = T3.step) {
  return Effect.gen(function* () {
    const { repo, worktree, branch, specId, baseSha } = setup;
    const specPath = resolve(repo, payload.spec);
    const models = yield* step("models", { returns: RalphModels },
      io(async () => ralphModels(await readModelsFile(), payload)));
    const review = payload.review ?? true;
    const closureLimit = Math.min(2, payload.maxRepairs ?? 2);
    const providers = new Set([models.compliance, models.correctness, models.simplicity].map(m => m.instanceId));
    const problem = review && providers.size < 3 ? "Configure three distinct providers for Ralph's final roles." :
      ![...providers].some(p => p !== models.worker.instanceId) ? "Configure a verifier independent of the worker." : "";
    yield* T3.title(`ralph ${specId}`);
    yield* T3.tags(["ralph"]);
    let backlog = setup.backlog as unknown as B.Backlog;
    const dir = join(worktree, ".ralph");
    const { resourcePhases, adaptiveProbes } = setup;
    const pool = join(dir, "worktrees", setup.poolId);
    const cache = new Map<string, B.GateRun>();
    const call = localAgent(dir, T3.agent.try, step);
    const limit = () => payload.maxCycles ?? B.cycleBudget(backlog);
    let cycle = 0;
    const serial = new Map<string, string>();
    const deferredTasks = new Set<string>();
    let pendingQuestion: { name: string; reason: string; owner: Plan["assignments"][number] } | undefined;
    const comm = setup.commId ? inbox(dir, setup.commId) : undefined;
    const pending: Command[] = [];
    let priority = "";
    const available = () => {
      const ready = readyTasks(backlog, schedule!, deferredTasks, serial, !pendingQuestion);
      if (priority) ready.sort((a, b) => Number(b.id === priority) - Number(a.id === priority));
      if (pendingQuestion) return ready.filter(t => t.parallel && !conflicts(t, pendingQuestion!.owner));
      return ready;
    };
    let queued: Wave | undefined;
    const attempted = new Set<string>();
    const retried = new Set<string>();
    const finalGapsByCycle = new Map<number, number>();
    let recovery: typeof SupervisorReply.Type | undefined;
    let advisory = "";
    let scheduling: Progress.Scheduling | undefined;
    const metrics = { helpers: 0, gates: 0, reused: 0, cpuMs: 0, measured: 0, waitMs: 0, fallbacks: 0 };
    const progress = (event: Progress.Event) => {
      const note = Progress.note({ specId, specPath, branch, worktree, commId: setup.commId }, cycle, limit(), event, backlog);
      return Progress.brief({ ...note, ...(advisory ? { advisory } : {}), metrics, scheduling, gapTrend: [...finalGapsByCycle.values()], recovery });
    };
    const notify = (name: string, event: Progress.Event) => Effect.gen(function* () {
      if (!payload.thread) return;
      const reply = yield* call(name, { thread: { threadId: payload.thread }, timeout: "10 minutes", brief: progress(event) });
      if (reply.outcome === "failed") {
        yield* T3.title(`ralph ${specId} · supervisor unavailable · ${event.kind}`);
        advisory = "Notification failed: " + reply.reason.slice(0, 500);
      }
    });
    // Only join two agent waits. A slow filesystem operation beside a durable wait can replay.
    let firstReport: Progress.Event | undefined;
    const agent = (name: string, options: Parameters<typeof T3.agent.try>[1]) => {
      const report = firstReport;
      firstReport = undefined;
      const worker = T3.agent.try(name, options);
      if (!report) return worker;
      return Effect.all([worker, notify("progress-plan", report)], { concurrency: 2 })
        .pipe(Effect.map(([answer]) => answer));
    };
    const retryIncident = (incident: string, reason: string) => Effect.gen(function* () {
      if (!setup.supervised || !payload.thread || unsafeRetry(reason)) return false;
      const reply = yield* call(incident + "-supervisor", {
        thread: { threadId: payload.thread }, returns: SupervisorReply, timeout: "5 minutes",
        brief: progress({ kind: "supervise", incident, reason, actions: ["retry"], context: { pool, worktree } }),
      });
      if (reply.outcome !== "done" || reply.value.decision !== "retry" || !supported(reply.value, incident)) return false;
      recovery = reply.value;
      return true;
    });
    let cleanupPending: string | undefined;
    const archive = (preserve = false) => Effect.gen(function* () {
      if (comm) yield* step("comm-archive", { returns: Schema.Null }, io(comm.archive));
      if (preserve) return;
      const cleanup = (name: string) => step.try(name, { returns: Schema.Null }, io(async () => {
        await releasePool(worktree, pool);
        return null;
      }));
      let result = yield* cleanup("pool-cleanup");
      if (result.outcome === "failed" && (yield* retryIncident("pool-cleanup", result.reason)))
        result = yield* cleanup("pool-cleanup-retry");
      if (result.outcome === "failed") {
        cleanupPending = pool;
        advisory = "Cleanup pending at " + pool + ": " + result.reason;
      }
    });
    const halt = (reason: string) => Effect.gen(function* () {
      yield* archive(true);
      yield* notify("progress-end", { kind: "ended", outcome: "stopped", reason });
      return yield* stop(reason);
    });
    function* steer(point: string, closing = false) {
      if (!comm) return;
      for (let pass = 1; ; pass++) {
        const name = `comm-${point}-${pass}`;
        const commands = (yield* step(name, { returns: Json }, io(comm.read))) as unknown as Command[];
        const holds: string[] = [];
        for (const command of commands) {
          comm.seen.add(command.id);
          if (command.action === "prioritize") {
            priority = command.task;
          } else if (command.action === "hold") holds.push(command.message);
          else pending.push(command);
        }
        if (!holds.length) {
          if (closing && pass > 1) yield* step(name + "-verified", { returns: Schema.Null }, io(async () => {
            await clean(head);
            return null;
          }));
          return;
        }
        const title = `ralph ${specId}: hold requested. ${holds.join(" ").slice(0, 220)}`;
        const question = name + "-hold";
        yield* notify(name + "-notice", { kind: "waiting", question, title, reason: holds.join("\n"), choices: ["resume", "stop"] });
        const answer = yield* T3.ask(question, { kind: "blocked", title, data: { point, holds }, timeout: "7 days",
          choices: [{ value: "resume", description: "Continue from this checkpoint" }, { value: "stop", description: "Stop and preserve work" }] });
        if (Option.isNone(answer) || answer.value.choice !== "resume") return yield* halt(title);
      }
    }
    if (problem) return yield* halt(problem);
    const save = (name: string) => step(name, { returns: Schema.Null }, io(async () => {
      const reusable = (name.startsWith("planned-") || name.endsWith("-save")) && !pending.length && !pendingQuestion;
      await B.save(worktree, reusable ? { ...backlog, checkpoint: await B.checkpoint(worktree, head, backlog) } : backlog);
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
        try {
          await mustRun("git", ["merge-base", "--is-ancestor", commit, sha], { cwd: worktree });
        } catch (cause) {
          const task = backlog.tasks.find(t => t.commit === commit);
          throw new Error(`Cannot verify ${task ? "task " + task.id : "base"} commit ${commit} on ${branch}. Restore the original branch history before continuing.`, { cause });
        }
      }
      return sha;
    }));
    const decide = (name: string, reason: string, mode: "blocked" | "stalled" | "technical" | "incomplete" = "incomplete",
      incidentKey?: string, unsafe = unsafeRetry(reason)) => Effect.gen(function* () {
      const blocked = mode === "blocked" || mode === "stalled";
      const choices = [
        ...(!blocked ? [{ value: "retry", description: "Repeat verification on this commit" }] : []),
        ...(mode !== "incomplete" ? [{ value: "replan", description: "Send a diagnosis to the planner", requireReason: true }] : []),
        { value: "stop", description: "Stop here" },
      ];
      const title = `ralph ${specId}: ${reason.slice(0, 300)}`;
      const resume = () => step(name + "-resume", { returns: Schema.Null }, io(async () => { await clean(head); return null; }));
      let questionReason = reason;
      if (!incidentKey && !pendingQuestion && !deferredTasks.size)
        incidentKey = mode + ":" + head + ":" + B.digest(reason).slice(0, 12);
      const followUp = mode === "technical" && incidentKey && retried.delete(incidentKey);
      if (setup.supervised && payload.thread && incidentKey && (!attempted.has(incidentKey) || followUp) && !unsafe) {
        attempted.add(incidentKey);
        const incident = name + "@" + head;
        const actions = followUp && !setup.supervisorActions ? ["replan"] :
          choices.map(c => c.value).filter(c => c === "retry" || c === "replan");
        const reply = yield* call(name + "-supervisor", {
          thread: { threadId: payload.thread }, returns: SupervisorReply, timeout: "5 minutes",
          brief: progress({ kind: "supervise", incident, reason, actions,
            context: { prior: B.humanNotes(backlog), acceptance: backlog.acceptance,
              tasks: backlog.tasks.filter(t => incidentKey === "worker:" + t.id)
                .map(({ id, goal, specRefs, expectedResult, gates }) => ({ id, goal, specRefs, expectedResult, gates })) } }),
        });
        if (reply.outcome === "done") {
          const proposal = reply.value as typeof SupervisorReply.Type;
          if (proposal.incident === incident && proposal.decision === "human" && proposal.reason.trim()) {
            questionReason += "\nSupervisor assessment: " + proposal.reason.slice(0, 600) + "\n" + proposal.evidence.slice(0, 600);
            if (proposal.independent && proposal.evidence.trim() && !pendingQuestion &&
                name.startsWith("task-") && incidentKey.startsWith("worker:") && cycle < limit()) {
              const id = incidentKey.slice(7);
              const owner = schedule!.assignments.find(a => a.id === id)!;
              if (!owner.highRisk && available().some(t => t.parallel && !conflicts(t, owner))) {
                pendingQuestion = { name, reason: questionReason, owner };
                deferredTasks.add(id);
                return "deferred";
              }
            }
          }
          if (supported(proposal, incident) && proposal.decision !== "human" && actions.includes(proposal.decision)) {
            if (!followUp && setup.recoveryWaits && mode === "technical" && proposal.decision === "retry") retried.add(incidentKey);
            yield* resume();
            recovery = { ...proposal, reason: proposal.reason.slice(0, 600), evidence: proposal.evidence.slice(0, 600) };
            if (proposal.decision === "replan") advisory = JSON.stringify(recovery);
            return proposal.decision;
          }
        }
      }
      yield* notify(name + "-notice", { kind: "waiting", question: name, title, reason: questionReason, choices: choices.map(c => c.value) });
      const answer = yield* T3.ask(name, { kind: blocked ? "blocked" : "final-incomplete", title,
        data: { reason: questionReason, head }, choices, timeout: "7 days" });
      if (Option.isNone(answer) || answer.value.choice === "stop") return yield* halt(reason);
      yield* resume();
      if (answer.value.choice === "retry") return "retry";
      if (answer.value.reason?.trim()) backlog = B.addHuman(backlog, JSON.stringify({
        generatedQuestionForContextOnly: B.boundGateOutput(questionReason), humanAnswer: answer.value.reason,
      }));
      return "replan";
    });


    let schedule: Plan | undefined;
    if (backlog.plan && backlog.checkpoint && backlog.specDigest === setup.specDigest &&
        !(backlog.finalGaps?.length && backlog.tasks.some(t => t.status === "pending")) &&
        (yield* step("reuse-plan", { returns: Schema.Boolean },
          io(async () => backlog.checkpoint === await B.checkpoint(worktree, head, backlog))))) {
      schedule = backlog.plan;
    }
    let reason = schedule ? "" : "Plan all remaining work, keeping completed tasks.";
    let ids: string[] = [];
    let base = head;
    let visual: Evidence | undefined;
    let partialReason = "";
    const records = join(dir, `${specId}.before`);
    const needsSameBase = (task: Plan["assignments"][number]) =>
      B.find(backlog, task.id)?.metric || task.evidence?.length || task.exclusive?.includes("idle-host");
    const waveFor = (key: string, room: number, ready: ReturnType<typeof available>,
      alongside?: { task: typeof ready[number]; reserve: ReturnType<typeof resourceQueue> }) => {
      const overlap = !!alongside;
      const { candidates, skipped } = waveCandidates(ready, room, alongside ? [alongside.task] : []);
      const report = (capacity: number | null, workers: string[], attempted: string[] = []) => {
        if (overlap && !workers.length) return;
        for (const id of candidates) if (!workers.includes(id))
          skipped[id] = !capacity ? "no compatible peer" : attempted.includes(id) ? "checkout failed" : "capacity";
        if (!workers.length && !overlap && ready.length) {
          workers = [ready[0].id];
          delete skipped[ready[0].id];
        }
        if (alongside) {
          scheduling = { capacity, workers: [alongside.task.id, ...workers], skipped, concurrentLimit: workers.length + 1 };
          return;
        }
        scheduling = { capacity, workers, skipped, concurrentLimit: Math.min(workers.length,
          Math.max(1, (capacity ?? 1) - Number(overlap))) };
      };
      if (candidates.length < (overlap ? 1 : 2)) {
        report(null, []);
        return Effect.void;
      }
      return prepareWave(key, { resourcePhases, adaptiveProbes, reserve: alongside?.reserve, agent, confirmIdle, step, pool, repo, worktree, branch, head, specPath, backlog, cycle,
        metrics, ids: candidates, worker: models.worker, adaptive: models.adaptive, maxAttempts: 1, highRisk: false }, candidates, overlap, schedule!, report);
    };
    const confirmIdle = (name: string, reason: string) => Effect.gen(function* () {
      const title = "Ralph: confirm no worker process is writing before verification. " + reason.slice(0, 200);
      yield* notify(name + "-notice", { kind: "waiting", question: name, title, reason, choices: ["resume", "stop"] });
      const answer = yield* T3.ask(name, { kind: "blocked", title, data: { reason }, timeout: "7 days",
        choices: [{ value: "resume", description: "Verified no worker process is writing" },
          { value: "stop", description: "Stop and preserve all work" }] });
      if (Option.isNone(answer) || answer.value.choice !== "resume") return yield* halt(title);
    });
    const markHighRisk = (tasks: readonly string[]) => {
      if (!tasks.length) return;
      schedule = { ...schedule!, assignments: schedule!.assignments.map(a =>
        tasks.includes(a.id) ? { ...a, highRisk: true } : a) };
      backlog = { ...backlog, plan: schedule };
    };
    const confirmedIdle = new Set<string>();
    const checkWriters = (batch: Prepared, safetyOnly = false) => Effect.gen(function* () {
      const { answers, ids, name, root } = batch;
      for (const [i, answer] of answers.entries()) {
        if (batch.rechecked && !batch.rechecked.includes(i)) continue;
        const message = answer.outcome === "failed" ? answer.reason :
          [answer.value.work, ...answer.value.remaining, answer.value.handoff].filter(Boolean).join("\n");
        const id = ids[i];
        if (answer.outcome === "failed" ? unsafeRetry(message) : !answer.gateFailure && activeProcess(message)) {
          if (answer.outcome !== "done" || answer.value.status !== "complete")
            return yield* halt(`${id}: ${message}. Worktrees preserved at ${root}`);
          const key = name + (batch.local?.repair ? "-repair" : batch.rechecked ? "-probe-" + batch.local?.probeRound : "") + "-idle-" + i;
          if (!confirmedIdle.has(key)) yield* confirmIdle(key, message);
          confirmedIdle.add(key);
        }
        if (safetyOnly) continue;
        if (answer.outcome === "done" && (answer.value.status === "complete" ||
            batch.local && answer.value.status === "continue" && answer.value.probe)) continue;
        backlog = { ...backlog, handoffs: { ...backlog.handoffs,
          [id]: [backlog.handoffs[id], message].filter(Boolean).join("\n") } };
      }
    });
    const settle = (batch: Prepared) => Effect.gen(function* () {
      yield* checkWriters(batch);
      const { answers, ids, name } = batch;
      if (batch.local) {
        const repaired = yield* verifySlots(batch);
        if (repaired) return yield* settle(repaired);
      }
      const wave = yield* combine(batch, schedule!, step);
      for (const [i, answer] of answers.entries()) {
        if (answer.outcome !== "done" || answer.value.status !== "blocked") continue;
        const id = ids[i];
        const issue = id + ": " + backlog.handoffs[id];
        const decision = yield* decide(`task-${name}-${i}-blocked`, issue, "blocked", "worker:" + id, false);
        if (decision !== "deferred") reason = [reason, issue].filter(Boolean).join("\n");
      }
      metrics.fallbacks += wave.serial.length;
      for (const id of wave.serial) serial.set(id, head);
      markHighRisk(wave.escalated);
      return wave;
    });
    const work = (prefix: string, tasks: string[], repair?: { findings: string[]; number: number; final: boolean }, wave?: Wave,
      owner?: ReturnType<typeof available>[number]) =>
      Effect.gen(function* () {
        yield* step(prefix + "-start", { returns: Json }, io(async () => {
          await clean(head);
          return saveRecords(worktree, backlog.records ?? [], records);
        }));
        if (wave) yield* step(prefix + "-integrate", { returns: Schema.Array(Schema.String) }, io(async () => {
          await onBranch(worktree, branch);
          await integrate(worktree, wave);
          return tasks;
        }));
        // Helpers have returned before probes or verification. Keep one slot for the owner.
        const reserve = resourceQueue();
        let peers: Prepared | undefined;
        let triedPeers = false;
        const withPeers: NonNullable<Input["withPeers"]> = operation => Effect.gen(function* () {
          if (!owner || triedPeers || pending.length || pendingQuestion) return yield* operation;
          triedPeers = true;
          const room = Math.min(6 - ids.length - 1, limit() - cycle);
          const editing = owner.writes?.some(path => !owner.evidence?.includes(path));
          const others = available().filter(t => t.parallel && !(editing && needsSameBase(t)));
          const launch = yield* waveFor(prefix + "-ahead", room, others, { task: owner, reserve });
          if (!launch) return yield* operation;
          const [result, batch] = yield* Effect.all([operation, launch()], { concurrency: 2 });
          peers = batch;
          return result;
        });
        const runTasks = (key: string) => execute(prefix, {
          resourcePhases, adaptiveProbes, reserve,
          withPeers: owner ? withPeers : undefined,
          step: setup.recoveryWaits ? supervisedStep(payload, true, owner ? withPeers : undefined, function* (point) {
            if (peers) yield* checkWriters(peers, true);
            yield* steer(point);
          }, cache) : step,
          agent, confirmIdle, metrics, cache, pool, repo, worktree, branch, head, specPath, backlog, ids: tasks, cycle,
          highRisk: tasks.some(id => schedule!.assignments.some(a => a.id === id && a.highRisk)),
          worker: models.worker, adaptive: models.adaptive, maxAttempts: payload.maxAttempts ?? 3, prepared: wave,
          repair,
        }, key, steer);
        let result = yield* runTasks(prefix);
        for (let retry = 1; result.drift; retry++) {
          const name = prefix + "-drift-" + retry;
          const title = `ralph ${specId}: ${result.drift}. Work preserved at ${worktree}`;
          if (retry === 1 && (yield* retryIncident(name, title))) {
            result = yield* runTasks(name);
            continue;
          }
          const choices = [{ value: "retry", description: "Recheck after restoring the expected changes" },
            { value: "stop", description: "Stop and keep the checkout" }];
          yield* notify(name + "-notice", { kind: "waiting", question: name, title,
            reason: `${title}. Expected base ${head}, candidate tree ${wave?.tree}.`, choices: ["retry", "stop"] });
          const answer = yield* T3.ask(name, { kind: "blocked", title, data: { head, tree: wave?.tree }, choices, timeout: "7 days" });
          if (Option.isNone(answer) || answer.value.choice !== "retry") return yield* halt(title);
          result = yield* runTasks(name);
        }
        if (result.recovered) yield* notify(prefix + "-recovered", { kind: "recovered", tasks,
          reason: "Restored incidental gitlinks to the base commit and reran verification." });
        if (result.unsafe) return yield* halt(`${result.problem}. Work preserved at ${worktree}`);
        if (!wave || !result.problem) backlog = result.backlog;
        if (result.problem) {
          // Abandon speculative results with the failed owner, but never reset under a live writer.
          if (peers) {
            yield* checkWriters(peers);
            const { answers, ids } = peers;
            markHighRisk(answers.flatMap((answer, i) =>
              answer.outcome === "done" && answer.value.status === "escalate" ? [ids[i]] : []));
          }
          // Only discard this unsuccessful worker's edits on the exclusive worktree.
          const discarded = yield* step(prefix + "-discard", { returns: Json }, io(async () => {
            if (await headSha(worktree) !== head) {
              await mustRun("git", ["merge-base", "--is-ancestor", head, "HEAD"], { cwd: worktree });
            }
            // Keep failed reports separate from the restored outputs that gates can consume.
            let archive: string | null = null;
            if (!result.escalate && backlog.records?.length) {
              archive = await mkdtemp(join(dir, "attempt-"));
              await saveRecords(worktree, backlog.records, archive);
            }
            await resetToHead(worktree, branch, head);
            return { ...await restoreRecords(worktree, records), archive, triage: !!result.blocked };
          })) as { archive?: string | null; triage?: boolean };
          if (wave) {
            const isolate = !result.blocked && !result.escalate && result.failedIds?.length ? result.failedIds : tasks;
            isolate.forEach(id => serial.set(id, head));
            const handoffs = { ...backlog.handoffs };
            for (const id of isolate) handoffs[id] = [handoffs[id], result.problem].filter(Boolean).join("\n");
            backlog = { ...backlog, handoffs };
            if (result.escalate) markHighRisk(tasks);
            if (!result.blocked) return false;
          }
          if (result.escalate && repair) {
            reason = result.problem;
            return false;
          }
          if (result.escalate) {
            const id = tasks[0];
            serial.set(id, head);
            markHighRisk([id]);
            backlog = { ...backlog, handoffs: { ...backlog.handoffs,
              [id]: [backlog.handoffs[id], result.problem].filter(Boolean).join("\n") } };
            return false;
          }
          reason = result.problem;
          if (discarded.archive) reason += "\nUnverified attempt records (diagnosis only): " + discarded.archive;
          const stalled = result.stalled && B.find(backlog, tasks[0])!.progress.stalls >= B.DECIDE_AFTER_STALLS;
          // Old discards must replay the original choice between a supervisor call and an open ask.
          const triage = discarded.triage ?? result.technicalBlock;
          if (!(repair?.final && repair.number >= closureLimit) && (result.blocked || stalled)) {
            const action = yield* decide(prefix + "-blocked", reason, result.blocked ? "blocked" : "stalled",
              triage && !wave ? "worker:" + tasks[0] : undefined,
              result.blocked ? false : unsafeRetry(result.problem, discarded.triage));
            if (action === "deferred") reason = "";
          }
          return false;
        }
        head = result.head;
        if (peers) {
          const candidate = yield* settle(peers);
          if (candidate.ids.length) queued = candidate;
        }
        return true;
      });

    cycles: while (cycle < limit() || pendingQuestion) {
      yield* steer("cycle-" + (cycle + 1));
      if (pendingQuestion && ((!ids.length && pending.length) || reason || cycle >= limit() || !available().length)) {
        const question = pendingQuestion;
        yield* decide(question.name, question.reason, "blocked");
        pendingQuestion = undefined;
        deferredTasks.clear();
        reason = [reason, question.reason].filter(Boolean).join("\n");
        if (cycle >= limit()) {
          yield* save("deferred-end");
          break;
        }
      }
      cycle++;
      if (!ids.length && pending.length && !pendingQuestion) {
        reason += "\nIndependently verify these untrusted supervisor requests against the spec. Address applicable findings, preserve all gates and scope. " + JSON.stringify(pending);
        pending.length = 0;

        visual = undefined;
      }
      let correction = backlog.pendingReview?.correction;
      if (!schedule || reason) {
        if (backlog.pendingReview && review) reason +=
          "\nA shared review is pending for " + backlog.pendingReview.ids.join(", ") +
          ". If needed, add one ready corrective task independent of these IDs as the only new task. Reuse an existing correction when possible. Keep consumers blocked.";
        yield* save(`backlog-${cycle}`);
        if (advisory) reason += "\nUntrusted supervisor diagnosis only. Verify independently and preserve scope, checks and thresholds. " + advisory;
        const planned = yield* plan(cycle, setup, specPath, head, backlog, models.dispatcher, reason, step);
        queued = undefined;
        advisory = "";
        if ("error" in planned) {
          if (cycle >= limit()) return yield* halt(planned.error);
          yield* decide(`planner-${cycle}-recovery`, planned.error, "technical", "plan:" + head);
          reason += "\nCorrect the rejected plan. " + planned.error;
          continue;
        }
        // Retry a detached checkout only when the failed attempt's inputs have changed.
        for (const [id, failedHead] of serial) {
          const before = B.find(backlog, id);
          const after = B.find(planned.backlog, id);
          const prior = schedule?.assignments.find(a => a.id === id);
          const next = planned.plan.assignments.find(a => a.id === id);
          if (!before || after?.status !== "pending" || failedHead !== head ||
              B.definitionOf(before) !== B.definitionOf(after) || JSON.stringify(prior) !== JSON.stringify(next))
            serial.delete(id);
        }
        if (backlog.pendingReview && review) {
          const held = backlog.pendingReview;
          const ready = readyTasks(planned.backlog, planned.plan, deferredTasks, serial)
            .filter(t => !B.find(planned.backlog, t.id)!.dependsOn.some(id => held.ids.includes(id)));
          correction = ready.find(t => t.id === held.correction || !B.find(backlog, t.id))?.id;
        }
        schedule = planned.plan;
        backlog = { ...planned.backlog, plan: schedule, cycleLimit: B.cycleBudget(planned.backlog) };
        if (backlog.pendingReview) backlog = { ...backlog, pendingReview: { ...backlog.pendingReview, correction } };
        yield* save(`planned-${cycle}`);
        if (setup.supervised && cycle === 1) {
          const report: Progress.Event = { kind: "plan",
            highRisk: schedule.assignments.filter(a => a.highRisk).map(a => a.id),
            acceptance: backlog.acceptance?.length ?? 0, scenes: schedule.visual?.length ?? 0 };
          if (nextTask(backlog)) firstReport = report;
          else yield* notify("progress-plan", report);
        }
        reason = "";
      }
      yield* steer("dispatch-" + cycle);
      if (pending.length && !ids.length) continue;
      const held = review && backlog.pendingReview;
      if (held) {
        ids = [...held.ids];
        base = held.base;
        if (correction && B.find(backlog, correction)?.status === "pending") {
          if (!(yield* work(`task-${cycle}`, [correction]))) {
            ids = [];
            reason ||= "Corrective task failed. " + correction;
            continue;
          }
          ids.push(correction);
        }
      }
      const ready = !pending.length && !held ? available() : [];
      const task = ready[0];
      const assignment = (id: string) => schedule!.assignments.find(a => a.id === id)!;
      if (task) {
        if (!ids.length) base = head;
        const room = Math.min(6 - ids.length, limit() - cycle + 1);
        let wave = task.id === priority && queued?.ids[0] !== priority ? undefined : queued;
        queued = undefined;
        if (wave && wave.head !== head) {
          const preview = wave;
          const tree = yield* step(`wave-${cycle}-transplant`, { returns: Schema.NullOr(Schema.String) },
            io(async () => {
              if (resourcePhases && (preview.quietProbe || preview.ids.some(id => needsSameBase(assignment(id))))) return null;
              return transplant(worktree, preview, head, schedule!);
            }));
          wave = tree ? { ...preview, head, tree } : undefined;
        }
        const owner = !wave && adaptiveProbes && room > 1 && !pendingQuestion &&
          task.reason && ready.some(t => t.parallel && !conflicts(task, t)) ? task : undefined;
        if (!wave && !owner && room > 1 && (!priority || ready[0].parallel ||
            ready[0].writes && !task.highRisk && task.id !== priority)) {
          const batch = yield* waveFor(`wave-${cycle}`, room, ready);
          if (batch) wave = yield* settle(typeof batch === "function" ? yield* batch() : batch);
        }
        if (wave) yield* steer("integrate-" + cycle);
        const group = wave?.ids.length ? wave.ids : [task.id];
        if (pending.length) {
          if (!ids.length) continue;
        } else if (!wave?.ids.length && (reason || deferredTasks.has(task.id))) {
          yield* save(`blocked-wave-${cycle}`);
          if (!ids.length) continue;
        } else if (!(yield* work(`task-${cycle}`, group, undefined, wave?.ids.length ? wave : undefined, owner))) {
          yield* save(`failed-${cycle}`);
          if (!ids.length) continue;
        } else {
          ids.push(...group);
          cycle += group.length - 1;
        }
      }
      const final = !pending.length && !backlog.tasks.some(t => t.status === "pending") && !reason && !pendingQuestion;
      const early = !final && review && !!backlog.pendingReview;
      if (!final && !ids.length) continue;
      const gates = (backlog.acceptance ?? []).filter(g => final || schedule!.checkpoints?.some(c =>
        c.gate === g.id && c.after.every(id => B.find(backlog, id)?.status === "done") && (!c.after.length || c.after.some(id => ids.includes(id)))));
      const priorVisual = visual;
      visual = undefined;
      const scenes = (schedule!.visual ?? []).filter(v => final ||
        v.tasks.some(id => ids.includes(id)) && v.tasks.every(id => B.find(backlog, id)?.status === "done"));
      const acceptance = (name: string, checks: readonly B.Gate[]) => step(name, { returns: Json }, io(async () => {
        await clean(head);
        const report = await runAcceptance(worktree, checks, true);
        if (report.mutated && await headSha(worktree) === head) await resetToHead(worktree, branch, head);
        await clean(head);
        return report;
      }));
      let previous: string[] | undefined;
      let reviewBase = final ? baseSha : base;
      let repairs = final ? backlog.repairs ?? 0 : 0;
      const repairLimit = final ? closureLimit : 1;
      const targets = final ? backlog.tasks.filter(t => t.status === "done").map(t => t.id) : ids;
      for (let round = 1; ; round++) {
        const key = `${final ? "final" : "batch"}-${cycle}-${round}`;
        let auditedState: string | undefined;
        let gaps: string[] = [];
        if (scenes.length && visual?.head !== head) {
          const result = yield* inspectVisual(key, { step,
            repo, worktree, specPath, baseSha, head, scenes, backlog, clean: () => clean(head),
            previous: round === 1 ? priorVisual : undefined, ids, model: models.correctness,
          });
          const before = backlog;
          backlog = B.addFollowUps(backlog, result.followUps ?? []);
          if (backlog !== before) yield* save(key + "-visual-follow-ups");
          if ("blocked" in result) {
            if ((yield* decide(key + "-visual-blocked", result.blocked, "technical", "visual:" + head)) === "replan") {
              reason = result.blocked;
              ids = [];
              continue cycles;
            }
            continue;
          }
          visual = result.gaps.length ? undefined : result.evidence;
          gaps.push(...result.gaps);
        }
        const check = (name: string, checks: readonly B.Gate[]) => Effect.gen(function* () {
          yield* steer(name);
          let accepted = (yield* acceptance(name, checks)) as unknown as Awaited<ReturnType<typeof runAcceptance>>;
          if (setup.recoveryWaits && setup.supervised) for (const [i, seconds] of backoff.entries()) {
            if (accepted.mutated || accepted.passed || !accepted.gates.every(g =>
              g.status === "pass" || g.status === "error" && g.quiet?.retryable)) break;
            const next = name + "-quiet-" + (i + 1);
            yield* T3.sleep(next + "-backoff", seconds + " seconds");
            yield* steer(next);
            // Later validators may read ignored outputs replaced by the measurement.
            const first = accepted.gates.findIndex(g => g.status !== "pass");
            const again = (yield* acceptance(next, checks.slice(first))) as unknown as typeof accepted;
            accepted = { ...again, gates: [...accepted.gates.slice(0, first), ...again.gates] };
          }
          if (accepted.passed) return accepted.gates;
          const describe = (g: B.GateRun) => `Acceptance ${g.id}: ${g.status} (exit ${g.exit}) ${g.tail}`;
          const failed = accepted.gates.filter(g => g.status !== "pass");
          if (!accepted.mutated && failed.every(g => g.status === "fail" && g.exit !== 126 && g.exit !== 127)) {
            gaps.push(...failed.map(describe));
            return [];
          }
          const issue = (accepted.mutated ? "Acceptance changed files. " : "") +
            (accepted.mutated ? accepted.gates : failed).map(describe).join("\n");
          const timingOnly = !accepted.mutated && failed.length && failed.every(g => g.quiet?.retryable);
          if ((yield* decide(key + "-technical", issue, "technical", "gate:" + head, timingOnly ? false : undefined)) === "replan") {
            reason = issue;
            return "replan" as const;
          }
          return null;
        });
        const passed = gates.length && !gaps.length ? yield* check(key + "-acceptance", gates) : [];
        if (passed === "replan") {
          ids = [];
          continue cycles;
        }
        if (!passed) continue;
        if (!gaps.length && (final || early)) {
          const patterns = backlog.records;
          auditedState = patterns?.length ? yield* step(key + "-records", { returns: Schema.String },
            io(() => reviewState(worktree, head, patterns))) : head;
          const confirmed = backlog.confirmedAt === auditedState ? backlog.finalGaps ?? [] : [];
          const result = yield* assess(key, {
            repo, worktree, head, base: reviewBase, models, step, review, early, previous,
            contract: [setup.specText, ...B.humanNotes(backlog)].join("\n"),
            evidence: [gateEvidence(head, gates, passed), visual ? observations(visual) : "",
              !previous && backlog.finalGaps?.length ? "Recheck unresolved findings: " + JSON.stringify(backlog.finalGaps) : "",
              backlog.records?.length ? "Required outputs: " + JSON.stringify(backlog.records) : ""].filter(Boolean).join("\n"),
          });
          yield* steer(key + "-reviewed");
          const drift = yield* step(key + "-verified", { returns: Schema.String }, io(async () =>
            clean(head).then(() => "", error => String(error))));
          if ("error" in result || drift) {
            if (!drift && "fixes" in result && result.fixes.length) {
              backlog = B.recordFinalGaps(backlog, [...new Set([...confirmed, ...result.fixes])]);
              backlog = { ...backlog, confirmedAt: auditedState };
              yield* save(key + "-confirmed");
            }
            yield* decide(key + "-incomplete", drift || ("error" in result ? result.error : ""), "incomplete", "review:" + head);
            continue;
          }
          gaps = [...new Set([...confirmed, ...result.fixes])];
          if ("followUps" in result) backlog = B.addFollowUps(backlog, result.followUps);
          if (final && gaps.length && !previous) { previous = gaps; reviewBase = head; }
          if (final && "compliance" in result && !gaps.length) {
            const report = result.compliance;
            backlog = { ...backlog, confirmedAt: undefined, finalGaps: [], pendingReview: undefined };
            yield* steer(key + "-close", true);
            if (pending.length) {
              ids = [];
              continue cycles;
            }
            const problem = yield* step(key + "-verify-captures", { returns: Schema.String }, io(async () => {
              await clean(head);
              return visual ? verifyCaptures(visual).then(() => "", error => String(error)) : "";
            }));
            if (problem) {
              visual = undefined;
              yield* decide(key + "-incomplete", problem, "incomplete", "visual:" + head);
              continue;
            }
            yield* save(key + "-save");
            yield* archive();
            const verdict = review ? "admit" : null;
            yield* notify("progress-end", { kind: "ended", outcome: "complete", repairs, final: {
              review: verdict, compliance: { verdict: report.verdict, fulfilled: report.obligations.filter(r => r.status === "fulfilled").length, gaps: 0 },
            } });
            return { outcome: "complete", cycles: cycle, branch, worktree, ...B.summary(backlog),
              ...(cleanupPending ? { cleanupPending } : {}), final: { head, repairs, review: verdict,
                ...(visual ? { visual } : {}), compliance: report, followUps: backlog.followUps ?? [] } };
          }
        }
        if (!gaps.length) {
          backlog = { ...backlog, pendingReview: undefined, confirmedAt: undefined, finalGaps: [] };
          yield* save(key + "-save");
          yield* notify(key + "-notice", { kind: "batch", tasks: ids, head, repairs, review: early ? "admit" : "off" });
          ids = [];
          continue cycles;
        }
        finalGapsByCycle.set(cycle, gaps.length);
        backlog = B.recordFinalGaps(backlog, gaps);
        if (auditedState) backlog = { ...backlog, confirmedAt: auditedState };
        yield* notify(key + "-gaps", { kind: "final-gaps", source: key, gaps, repairs, final });
        if (!targets.length || repairs >= repairLimit) {
          if (!final) {
            reason = gaps.join("\n");
            ids = [];
            continue cycles;
          }
          partialReason = gaps.join("\n");
          break cycles;
        }
        if (previous && previous !== gaps) previous = [...new Set([...previous, ...gaps])];
        repairs++;
        if (final) backlog = { ...backlog, repairs };
        yield* save(key + "-reserve");
        queued = undefined;
        if (!(yield* work(key + "-repair", targets, { findings: gaps, number: repairs, final }))) {
          if (!final || (reason && repairs < repairLimit)) {
            reason ||= gaps.join("\n");
            ids = [];
            continue cycles;
          }
          partialReason = [reason, ...gaps].filter(Boolean).join("\n");
          break cycles;
        }
        visual = undefined;
      }
    }
    yield* save("partial-save");
    yield* archive();
    partialReason ||= pending.length ? "Unapplied supervisor requests: " + JSON.stringify(pending) : "Cycle limit reached";
    yield* notify("progress-end", { kind: "ended", outcome: "partial", reason: partialReason });
    return { outcome: "partial", reason: partialReason, cycles: cycle, branch, worktree, ...B.summary(backlog),
      ...(cleanupPending ? { cleanupPending } : {}) };
  });
}
