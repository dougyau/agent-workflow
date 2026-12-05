// Ralph loop: dispatcher → worker → gates → commit, one task per cycle, up to maxCycles.
// Each task that passes its gates is reviewed by the council (lib/council.ts) before its commit.
// Port of Pitako's /execute core without the final phase.
//
// Start: t3 workflow start ralph --key <spec-id> --input '{"repo":"/abs/repo","spec":"specs/x.md"}'
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import * as B from "./lib/backlog.ts";
import * as Brief from "./lib/briefs.ts";
import * as Council from "./lib/council.ts";
import * as Core from "./lib/council-core.ts";
import { runGates } from "./lib/gates.ts";
import { commitAll, ensureExcluded, ensureWorktree, resetToHead, status } from "./lib/git.ts";
import { io } from "./lib/io.ts";
import { ralphModels, readModelsFile } from "./lib/models.ts";
import { Json, Payload, RalphModels, Selection, Setup, WorkerResult } from "./lib/schemas.ts";

const { workflow, step, agent, ask, stop, title, tags } = T3;

const SPEC_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// The journal stores strict JSON: drop keys whose value is undefined (an optional field the
// agent left out) before a step returns its value.
const plain = <A>(value: A): A => JSON.parse(JSON.stringify(value));


// ---- workflow ------------------------------------------------------------------------------

export default workflow(
  "ralph",
  {
    version: 1,
    payload: Payload,
    asks: {
      blocked: "Worker blocked",
      "needs-decision": "Task keeps stalling",
      "review-incomplete": "Review could not finish",
    },
  },
  Effect.fn(function* (payload) {
    const maxCycles = payload.maxCycles ?? 3;
    const maxAttempts = payload.maxAttempts ?? 3;
    const reviewOn = payload.review ?? true;
    const maxRepairs = payload.maxRepairs ?? 1;

    const setup = yield* step(
      "setup",
      { returns: Setup },
      io(async () => {
        const repo = resolve(payload.repo);
        const specPath = isAbsolute(payload.spec) ? payload.spec : join(repo, payload.spec);
        const specId = basename(specPath).replace(/\.md$/, "");
        if (!SPEC_ID.test(specId)) throw new Error(`spec id "${specId}" must match ${SPEC_ID}`);
        const specText = await readFile(specPath, "utf8");
        const worktree = await ensureWorktree({
          repo,
          path: join(dirname(repo), "worktrees", basename(repo), `ralph-${specId}`),
          branch: `ralph/${specId}`,
          base: payload.base ?? "HEAD",
        });
        await ensureExcluded(repo, ".ralph/");
        const specDigest = B.digest(specText);
        const backlog = await B.load(worktree.path, specId, specDigest);
        return { repo, specId, specText, specDigest, worktree: worktree.path, branch: worktree.branch, backlog };
      }),
    );
    const models = yield* step(
      "models",
      { returns: RalphModels },
      io(async () => plain(ralphModels(await readModelsFile(), payload))),
    );
    const councilProblem = reviewOn ? Core.membersProblem(models.review.members) : undefined;
    if (councilProblem) return yield* stop(`${councilProblem} (set "review": false to run without review)`);
    yield* title(`ralph ${setup.specId}`);
    yield* tags(["ralph"]);

    const context: Brief.Context = { specId: setup.specId, specText: setup.specText, branch: setup.branch };
    const workspace = { type: "existing_worktree" as const, worktreePath: setup.worktree };
    let backlog = setup.backlog as unknown as B.Backlog;
    const finish = (outcome: string, cycles: number) => ({
      outcome,
      cycles,
      branch: setup.branch,
      worktree: setup.worktree,
      ...B.summary(backlog),
      // The council table of each reviewed task, for a PR description.
      reviews: Object.fromEntries(
        backlog.tasks
          .filter((task) => task.status === "done" && (task.reviews?.length ?? 0) > 0)
          .map((task) => [task.id, Core.councilTable(task.reviews!)]),
      ),
    });

    for (let cycle = 1; cycle <= maxCycles; cycle++) {
      // -- dispatcher: one task, with one retry on a rejected selection ------------------------
      let selected: string | null | undefined;
      let rejection: string | undefined;
      for (const suffix of ["", "-retry"]) {
        const dispatcher = yield* agent.try(`dispatcher-${cycle}${suffix}`, {
          project: setup.repo,
          workspace,
          interactionMode: "plan",
          model: models.dispatcher,
          title: `ralph ${setup.specId}: dispatcher ${cycle}`,
          brief: Brief.dispatcher(context, backlog, rejection),
          returns: Selection,
          timeout: "1 hour",
        });
        if (dispatcher.outcome === "failed") {
          rejection = dispatcher.reason;
          continue;
        }
        const applied = yield* step(
          `apply-${cycle}${suffix}`,
          { returns: Json },
          io(async () => {
            const dirty = await status(setup.worktree);
            if (dirty !== "") {
              await resetToHead(setup.worktree);
              return { ok: false, reason: `the dispatcher is read-only but changed:\n${dirty}` };
            }
            const result = B.applySelection(backlog, dispatcher.value as B.Selection, setup.specDigest, cycle);
            if (result.ok) await B.save(setup.worktree, result.backlog);
            return plain(result);
          }),
        );
        const result = applied as unknown as ReturnType<typeof B.applySelection>;
        if (result.ok) {
          backlog = result.backlog;
          selected = result.select;
          break;
        }
        rejection = result.reason;
      }
      if (selected === undefined) continue; // two rejected selections use up the cycle
      if (selected === null) return finish("complete", cycle);
      const id = selected;

      // -- worker attempts on the selected task: gates, then the council, then the commit --------
      let end: B.CycleEnd | "done" = "gaps";
      let endReason = `no attempt finished the task in ${maxAttempts} attempts`;
      let thread: Parameters<typeof agent>[1]["thread"];
      let previous: B.WorkerResult | undefined;
      let diagnosis = "";
      let repairFindings = "";
      let repairs = 0;
      const rounds: Council.RoundResult[] = [];
      for (let attempt = 1; attempt <= maxAttempts + repairs; attempt++) {
        const name = `worker-${cycle}-${attempt}`;
        const worker = yield* agent.try(
          name,
          thread && previous
            ? {
                thread,
                brief: repairFindings
                  ? Brief.repair(attempt, repairFindings)
                  : Brief.retry(attempt, previous, diagnosis),
                returns: WorkerResult,
                timeout: "4 hours",
              }
            : {
                project: setup.repo,
                workspace,
                runtimeMode: "full-access",
                model: models.worker,
                title: `ralph ${setup.specId}: ${id}`,
                brief: Brief.worker(context, backlog, B.find(backlog, id)!),
                returns: WorkerResult,
                timeout: "4 hours",
              },
        );
        repairFindings = "";
        if (worker.outcome === "failed") {
          end = "failed";
          endReason = worker.reason;
          break;
        }
        thread = worker.thread;
        previous = worker.value as B.WorkerResult;
        if (previous.status === "blocked") {
          end = "blocked";
          endReason = previous.remaining.join("\n") || previous.work;
          break;
        }

        const report = yield* step(
          `gates-${cycle}-${attempt}`,
          { returns: Json },
          io(async () => plain(await runGates(setup.worktree, B.find(backlog, id)!, previous!.status === "complete"))),
        );
        const settled = B.recordAttempt(backlog, id, previous, report as unknown as B.GateReport);
        backlog = (yield* step(
          `settle-${cycle}-${attempt}`,
          { returns: Json },
          io(async () => {
            await B.save(setup.worktree, settled.backlog);
            return plain(settled.backlog);
          }),
        )) as unknown as B.Backlog;

        if (!settled.ready) {
          diagnosis = settled.diagnosis;
          if (settled.stalled) {
            end = "stall";
            endReason = `${B.STALL_AFTER} attempts without improvement:\n${diagnosis}`;
            break;
          }
          if (previous.status === "gaps") {
            endReason = previous.remaining.join("\n") || "the worker could not make further progress";
            break;
          }
          continue;
        }

        // The gates passed. The council reviews the uncommitted change before it is committed.
        const task = B.find(backlog, id)!;
        let admitted = !reviewOn;
        let note: string | undefined;
        while (reviewOn) {
          const index = rounds.length + 1;
          const round = yield* Council.round(`review-${cycle}-${index}`, {
            project: setup.repo,
            checkout: setup.worktree,
            target: { kind: "diff", reference: `task ${id} (${task.title}) on ${setup.branch}`, base: "HEAD" },
            brief: Brief.review(context, backlog, task),
            members: models.review.members,
            synthesizer: models.review.synthesizer ?? undefined,
            threshold: models.review.threshold,
            prior: rounds.length > 0 ? Core.priorText(rounds, previous.work) : undefined,
          });
          rounds.push(round);
          if (round.verdict === "admit" || round.verdict === "contested") {
            admitted = true;
            if (round.verdict === "contested") note = round.reason;
            break;
          }
          if (round.verdict === "revise") break;
          // incomplete: a member or the synthesis failed, or a reviewer changed the checkout.
          const answer = yield* ask(`review-decide-${cycle}-${index}`, {
            title: `ralph ${setup.specId}: review of ${id} could not finish`,
            kind: "review-incomplete",
            data: { task: id, reason: round.reason, scores: round.scores, threads: round.threads },
            choices: [
              { value: "retry", description: "Run the review round again" },
              { value: "admit", description: "Commit the task without a complete review", requireReason: true },
              { value: "discard", description: "Drop this attempt and go back to the dispatcher" },
              { value: "stop", description: "End the run here" },
            ],
            timeout: "7 days",
          });
          const choice = Option.isNone(answer) ? "stop" : answer.value.choice;
          if (choice === "stop") return yield* stop(`${id}: review incomplete. ${round.reason}`.slice(0, 500));
          if (choice === "admit") {
            admitted = true;
            note = `admitted by a person after an incomplete review (${round.reason}): ${Option.isSome(answer) ? (answer.value.reason ?? "") : ""}`;
            break;
          }
          if (choice === "discard") break;
        }

        if (admitted) {
          const scores = rounds.map((round) => round.scores.map(({ member, score }) => ({ member, score })));
          backlog = (yield* step(
            `commit-${cycle}-${attempt}`,
            { returns: Json },
            io(async () => {
              const sha = await commitAll(setup.worktree, `ralph(${setup.specId}): ${task.id} ${task.title}`);
              let next = note ? B.noteReview(backlog, id, cycle, "review-note", note) : backlog;
              next = B.markCommitted(next, id, cycle, sha, scores);
              await B.save(setup.worktree, next);
              return plain(next);
            }),
          )) as unknown as B.Backlog;
          end = "done";
          break;
        }

        const last = rounds[rounds.length - 1];
        if (last.verdict === "revise" && repairs < maxRepairs) {
          repairs++;
          repairFindings = Core.repairText(last);
          backlog = B.noteReview(backlog, id, cycle, "review-revise", last.reason);
          continue;
        }
        end = last.verdict === "revise" ? "rejected" : "failed";
        endReason =
          last.verdict === "revise"
            ? `the review still found defects after ${repairs} repair(s):\n${Core.repairText(last)}`
            : `the review could not finish and the attempt was discarded: ${last.reason}`;
        break;
      }
      if (end === "done") continue;

      // -- the task did not finish: drop its uncommitted work and record why -----------------
      const cycleEnd = end;
      backlog = (yield* step(
        `end-${cycle}`,
        { returns: Json },
        io(async () => {
          await resetToHead(setup.worktree);
          const next = B.endCycle(backlog, id, cycle, cycleEnd, endReason);
          await B.save(setup.worktree, next);
          return plain(next);
        }),
      )) as unknown as B.Backlog;

      const stalls = B.find(backlog, id)!.progress.stalls;
      const question =
        cycleEnd === "blocked"
          ? { kind: "blocked", title: `ralph ${setup.specId}: ${id} is blocked` }
          : cycleEnd === "stall" && stalls >= B.DECIDE_AFTER_STALLS
            ? { kind: "needs-decision", title: `ralph ${setup.specId}: ${id} stalled ${stalls} times` }
            : undefined;
      if (question) {
        const answer = yield* ask(`decide-${cycle}`, {
          title: question.title,
          kind: question.kind,
          data: { task: B.find(backlog, id), reason: endReason },
          choices: [
            { value: "replan", description: "Give the dispatcher a note and go on", requireReason: true },
            { value: "stop", description: "End the run here" },
          ],
          timeout: "7 days",
        });
        if (Option.isNone(answer) || answer.value.choice !== "replan") {
          return yield* stop(`${id}: ${cycleEnd}. ${endReason}`.slice(0, 500));
        }
        const note = `${id}: ${answer.value.reason ?? ""}`;
        backlog = (yield* step(
          `human-${cycle}`,
          { returns: Json },
          io(async () => {
            const next = B.addHuman(backlog, note);
            await B.save(setup.worktree, next);
            return plain(next);
          }),
        )) as unknown as B.Backlog;
      }
    }
    return finish("partial", maxCycles);
  }),
);
