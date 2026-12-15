// Ralph 4 shares setup, then runs committed batches in lib/batches.ts.
// Legacy v2/v3 loop, ported from Pitako's /execute. Each cycle:
//   dispatcher (changes no code; writes its answer to .ralph/) keeps the backlog and selects ONE task
//   → worker implements it → the workflow runs the task's gates
//   → the council reviews it for completeness, correctness and scope → the workflow commits it.
// When nothing is pending, the cycle is the final phase instead: the backlog's acceptance commands,
// a council review of the whole branch and a compliance check of every obligation of the spec.
// What the final phase finds missing goes back to the dispatcher as gaps to turn into tasks.
// With `thread`, the thread that started the run gets each cycle's result, each question and the
// end as JSON, and shows the user what matters in it.
//
// Start: t3 workflow start ralph --key <spec-id> --input '{"repo":"/abs/repo","spec":".ralph/plans/x.md"}'
import { existsSync } from "node:fs";
import { readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { batches } from "./lib/batches.ts";
import * as B from "./lib/backlog.ts";
import * as Brief from "./lib/briefs.ts";
import { commitTree, readGit } from "./lib/capture.ts";
import * as Council from "./lib/council.ts";
import * as Core from "./lib/council-core.ts";
import { runAcceptance, runGates } from "./lib/gates.ts";
import {
  commitAll,
  ensureExcluded,
  ensureWorktree,
  headSha,
  mergeBase,
  onBranch,
  ralphBase,
  resetToHead,
  status,
  uncommitTo,
  useWorktree,
} from "./lib/git.ts";
import { localAgent } from "./lib/delivery.ts";
import { configureEffort } from "./lib/worker-effort.ts";
import { io } from "./lib/io.ts";
import { ignoredDigest } from "./lib/ignored.ts";
import { ralphModels, readModelsFile } from "./lib/models.ts";
import { canRetryReview, checkoutState, differs, taskRound, type CheckoutState, type Repair } from "./lib/task-review.ts";
import * as Progress from "./lib/progress.ts";
import { restoreRecords, saveRecords } from "./lib/records.ts";
import { Compliance, DispatchDone, Json, Payload, PayloadV3, PayloadV4, RalphModels, RalphModelsV3, Selection, Setup, WorkerResult } from "./lib/schemas.ts";

const { workflow, step, agent, ask, stop, title, tags } = T3;

const SPEC_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// The journal stores strict JSON: drop keys whose value is undefined (an optional field the
// agent left out) before a step returns its value.
const plain = <A>(value: A): A => JSON.parse(JSON.stringify(value));

type ComplianceReport = typeof Compliance.Type;

/** The obligations a compliance report leaves open, or why the report cannot be trusted. */
const complianceGaps = (report: ComplianceReport): { gaps: string[] } | { invalid: string } => {
  if (report.verdict === "blocked") return { invalid: `compliance could not check: ${report.summary}` };
  if (report.obligations.length === 0) return { invalid: "compliance returned no obligations" };
  if (report.obligations.every((item) => item.status === "not-applicable")) {
    return { invalid: "compliance found every obligation not applicable" };
  }
  // The obligations decide, not the verdict the agent wrote.
  return {
    gaps: report.obligations
      .filter((item) => item.status === "gap")
      .map((item) => `Compliance: ${item.requirement} (${item.source}). ${item.evidence}`),
  };
};

// ---- workflow ------------------------------------------------------------------------------

const ralph = (version: 2 | 3 | 4) => workflow(
  "ralph",
  {
    version,
    payload: version === 4 ? PayloadV4 : version === 2 ? Payload : PayloadV3,
    asks: {
      blocked: "Worker blocked",
      "dispatcher-failed": "Dispatcher could not run",
      "needs-decision": "Task keeps stalling",
      "review-incomplete": "Review could not finish",
      "final-incomplete": "Final check could not finish",
    },
  },
  Effect.fn(function* (payload) {
    const maxAttempts = payload.maxAttempts ?? 3;
    const reviewOn = payload.review ?? true;
    const maxRepairs = payload.maxRepairs ?? 5;

    const setup = yield* step(
      "setup",
      { returns: Setup },
      io(async () => {
        const repo = resolve(payload.repo);
        const specPath = isAbsolute(payload.spec) ? payload.spec : join(repo, payload.spec);
        const specId = basename(specPath).replace(/\.md$/, "");
        if (!SPEC_ID.test(specId)) throw new Error(`spec id "${specId}" must match ${SPEC_ID}`);
        const specText = await readFile(specPath, "utf8");
        if (payload.worktree && payload.base) throw new Error("give base or worktree, not both");
        await ensureExcluded(repo, ".ralph/");
        const worktree = payload.worktree
          ? await useWorktree({ repo, path: payload.worktree })
          : await ensureWorktree({
              repo,
              path: join(dirname(repo), "worktrees", basename(repo), `ralph-${specId}`),
              branch: `ralph/${specId}`,
              base: payload.base ?? "HEAD",
            });
        const specDigest = B.digest(specText);
        const loaded = await B.load(worktree.path, specId, specDigest);
        const noted = B.addNotes(loaded, payload.notes ?? []);
        // The first run's base: a later run on the same backlog still reviews the whole branch. A
        // backlog from before `base` was kept, with done tasks, starts where ralph's first commit
        // for this spec does.
        const recover = noted.base === undefined && noted.tasks.some((task) => task.status === "done");
        const base = noted.base ?? (recover ? await ralphBase(worktree.path, specId) : undefined) ?? worktree.baseSha;
        const backlog = noted.base ? noted : { ...noted, base };
        if (backlog !== loaded) await B.save(worktree.path, backlog);
        return {
          repo,
          specId,
          specText,
          specDigest,
          worktree: worktree.path,
          branch: worktree.branch,
          baseSha: base,
          backlog,
        };
      }),
    );
    if (version === 4) return yield* batches(payload, setup, complianceGaps);
    const models = yield* step(
      "models",
      { returns: version === 3 ? RalphModelsV3 : RalphModels },
      io(async () => plain(ralphModels(await readModelsFile(), payload, version))),
    );
    const providerPrompts = version === 3 && "providerPrompts" in payload && payload.providerPrompts === true;
    const presentation = (model: { instanceId: string }) => providerPrompts ? model.instanceId : undefined;
    // Older journals have one council for both phases.
    const finalMembers = ("finalMembers" in models ? models.finalMembers : undefined) ?? models.review.members;
    const councilProblem = reviewOn
      ? Core.membersProblem(models.review.members) ?? Core.membersProblem(finalMembers)
      : undefined;
    if (councilProblem) return yield* stop(`${councilProblem} (set "review": false to run without review)`);
    yield* title(`ralph ${setup.specId}`);
    yield* tags(["ralph"]);

    const codegraph = yield* step(
      "codegraph",
      { returns: Schema.Boolean },
      io(async () => existsSync(join(setup.worktree, ".codegraph"))),
    );
    const context: Brief.Context = {
      version,
      specId: setup.specId,
      specPath: isAbsolute(payload.spec) ? payload.spec : join(setup.repo, payload.spec),
      specText: setup.specText,
      branch: setup.branch,
      notes: B.notesOf(setup.worktree),
      codegraph,
    };
    const workspace = { type: "existing_worktree" as const, worktreePath: setup.worktree };
    let backlog = setup.backlog as unknown as B.Backlog;
    const saved = (name: string, edit: (current: B.Backlog) => B.Backlog) =>
      step(
        name,
        { returns: Json },
        io(async () => {
          const next = edit(backlog);
          await B.save(setup.worktree, next);
          return plain(next);
        }),
      ).pipe(Effect.map((value) => value as unknown as B.Backlog));

    const finish = (outcome: string, cycles: number, final?: Record<string, unknown>) => ({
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
      ...(final ? { final } : {}),
    });

    // The dispatcher writes its answer to a file the workflow names, inside the run's worktree and
    // out of git: a large backlog is built in several edits, and a stopped run leaves its draft.
    const ralphDir = join(setup.worktree, ".ralph");
    const callAgent = localAgent(ralphDir);
    const answerFile = join(ralphDir, `${setup.specId}.dispatch.json`);
    const draftFile = join(ralphDir, `${setup.specId}.dispatch.draft.json`);
    const archiveOf = (cycle: number) => join(ralphDir, `${setup.specId}.dispatch-${cycle}.json`);
    const answerSchema = JSON.stringify(Schema.toJsonSchemaDocument(Selection), null, 1);

    // A fixed maxCycles, or a budget that follows the backlog as the dispatcher grows it.
    const cycleLimit = () => payload.maxCycles ?? B.cycleBudget(backlog);

    // Progress for the thread that started the run. A note may wait behind the user's own turn
    // there; past 10 minutes it is dropped, so the run never waits on it longer. A cycle's note goes
    // out while the next dispatcher works.
    const starter = payload.thread === undefined ? undefined : { threadId: payload.thread };
    const runInfo: Progress.RunInfo = {
      specId: setup.specId,
      specPath: context.specPath,
      branch: setup.branch,
      worktree: setup.worktree,
    };
    type Note = { readonly name: string; readonly brief: string };
    const noteOf = (name: string, cycle: number, event: Progress.Event): Note => ({
      name,
      brief: Progress.brief(Progress.note(runInfo, cycle, cycleLimit(), event, backlog)),
    });
    const send = (note: Note | undefined) =>
      starter === undefined || note === undefined
        ? Effect.void
        : callAgent(note.name, { thread: starter, brief: note.brief, timeout: "10 minutes" }).pipe(Effect.map(() => undefined));
    // Notes wait here and go out alongside the next agent call, so the run never waits on the thread.
    let queued: Note[] = [];
    const flush = () => {
      const notes = queued;
      queued = [];
      return Effect.forEach(notes, (note) => send(note)).pipe(Effect.map(() => undefined));
    };
    const alongside = <A, E, R>(call: Effect.Effect<A, E, R>) =>
      starter === undefined || queued.length === 0
        ? call
        : Effect.all([call, flush()], { concurrency: 2 }).pipe(Effect.map(([value]) => value));
    const done = (outcome: string, cycle: number, final?: Record<string, unknown>) =>
      Effect.gen(function* () {
        const result = finish(outcome, cycle, final);
        const review = final?.review as { verdict: string } | null | undefined;
        const compliance = final?.compliance as ComplianceReport | null | undefined;
        const summary: Progress.FinalSummary | undefined = final && {
          review: review?.verdict ?? null,
          compliance: compliance
            ? {
                verdict: compliance.verdict,
                fulfilled: compliance.obligations.filter((item) => item.status === "fulfilled").length,
                gaps: compliance.obligations.filter((item) => item.status === "gap").length,
              }
            : null,
          ...(typeof final.acceptedBy === "string" ? { acceptedBy: final.acceptedBy } : {}),
        };
        yield* flush();
        yield* send(noteOf("progress-end", cycle, { kind: "ended", outcome, ...(summary ? { final: summary } : {}) }));
        return result;
      });
    // The last commit the workflow trusts: the cycle's start, or the task it committed since.
    let trusted: string | undefined;
    const halt = (cycle: number, reason: string, preserve = false) =>
      Effect.gen(function* () {
        const at = trusted;
        // Keep the run's work for a person to look at, but never as a commit nobody reviewed.
        if (!preserve && at !== undefined) yield* step(`halt-${cycle}`, { returns: Schema.Null }, io(async () => (await uncommitTo(setup.worktree, setup.branch, at), null)));
        yield* flush();
        yield* send(noteOf("progress-end", cycle, { kind: "ended", outcome: "stopped", reason }));
        return yield* stop(reason);
      });
    const waiting = (name: string, cycle: number, title: string, choices: ReadonlyArray<{ value: string }>) =>
      Effect.gen(function* () {
        yield* flush();
        yield* send(noteOf(`${name}-notice`, cycle, { kind: "waiting", question: name, title, choices: choices.map((choice) => choice.value) }));
      });

    let cycles = 0;
    // The final reviews of this run, so a later one keeps what an earlier one decided.
    const finalRounds: Council.RoundResult[] = [];
    let lastFinal = 0;
    for (let cycle = 1; cycle <= cycleLimit(); cycle++) {
      cycles = cycle;
      // Only the workflow commits. A commit an agent made since the last trusted one (a dispatcher
      // that failed, an acceptance command) is dropped here; later ones are undone to here.
      const last = trusted;
      const head = yield* step(
        `head-${cycle}`,
        { returns: Schema.String },
        io(async () => {
          if (last === undefined) return headSha(setup.worktree);
          if ((await headSha(setup.worktree)) !== last) await resetToHead(setup.worktree, setup.branch, last);
          return last;
        }),
      );
      trusted = head;
      // -- dispatcher: one task, with one retry on a rejected selection ------------------------
      // An answer file still here was never applied (a stopped run): keep it as a draft to reuse.
      const prepared = yield* step(
        `dispatch-prepare-${cycle}`,
        { returns: Schema.Struct({ draft: Schema.NullOr(Schema.String) }) },
        io(async () => {
          // An earlier run's answer for this cycle number must never stand in for this one's.
          await rm(archiveOf(cycle), { force: true });
          // Left by acceptance commands or a cancelled run; apply would blame the dispatcher for it.
          if ((await status(setup.worktree)) !== "") await resetToHead(setup.worktree, setup.branch);
          // The brief sends the dispatcher to this file for the full tasks; make sure it holds them.
          await B.save(setup.worktree, backlog);
          if (existsSync(answerFile)) await rename(answerFile, draftFile);
          return { draft: existsSync(draftFile) ? draftFile : null };
        }),
      );
      let selected: string | null | undefined;
      let rejection: string | undefined;
      let dispatchThread: Parameters<typeof agent>[1]["thread"];
      let answered = false;
      for (const suffix of ["", "-retry"]) {
        const call = callAgent(
          `dispatcher-${cycle}${suffix}`,
          dispatchThread && rejection
            ? { thread: dispatchThread, brief: Brief.dispatcherRetry(answerFile, rejection), returns: DispatchDone, timeout: "2 hours" }
            : {
                project: setup.repo,
                workspace,
                runtimeMode: "full-access",
                model: models.dispatcher,
                title: `ralph ${setup.specId}: dispatcher ${cycle}`,
                brief: Brief.dispatcher(context, backlog, {
                  path: answerFile,
                  backlog: B.fileOf(setup.worktree, setup.specId),
                  schema: answerSchema,
                  draft: prepared.draft,
                  rejection,
                }, presentation(models.dispatcher)),
                returns: DispatchDone,
                timeout: "2 hours",
              },
        );
        const dispatcher = yield* alongside(call);
        if (dispatcher.outcome === "failed") {
          rejection = dispatcher.reason;
          dispatchThread = undefined;
          continue;
        }
        answered = true;
        dispatchThread = dispatcher.thread;
        const applied = yield* step(
          `apply-${cycle}${suffix}`,
          { returns: Json },
          io(async () => {
            if ((await headSha(setup.worktree)) !== head) {
              await resetToHead(setup.worktree, setup.branch, head);
              return { ok: false, reason: `the dispatcher may not commit; its commits were undone` };
            }
            const dirty = await status(setup.worktree);
            if (dirty !== "") {
              await resetToHead(setup.worktree, setup.branch);
              return { ok: false, reason: `the dispatcher may write only ${answerFile}, but changed:\n${dirty}` };
            }
            // A re-run after the answer was archived reads the archive.
            const archive = archiveOf(cycle);
            const file = existsSync(answerFile) ? answerFile : archive;
            if (!existsSync(file)) return { ok: false, reason: `there is no answer at ${answerFile}` };
            let selection: B.Selection;
            try {
              selection = Schema.decodeUnknownSync(Selection)(JSON.parse(await readFile(file, "utf8"))) as B.Selection;
            } catch (cause) {
              const message = cause instanceof Error ? cause.message : String(cause);
              return { ok: false, reason: `${answerFile} is not a valid answer: ${message}`.slice(0, 4000) };
            }
            const result = B.applySelection(backlog, selection, setup.specDigest, cycle);
            if (result.ok) {
              await B.save(setup.worktree, result.backlog);
              if (file === answerFile) await rename(answerFile, archive);
              await rm(draftFile, { force: true });
            }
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
      if (selected === undefined && !answered) {
        // The dispatcher never ran (it could not start, crashed or timed out): another cycle would
        // fail the same way, so a person decides.
        const askName = `dispatch-decide-${cycle}`;
        const title = `ralph ${setup.specId}: the dispatcher could not run`;
        if (cycle >= cycleLimit()) return yield* halt(cycle, `${title}, and no cycle is left: ${rejection ?? ""}`.slice(0, 500));
        const choices = [
          { value: "retry", description: "Run the dispatcher again in the next cycle" },
          { value: "stop", description: "End the run here" },
        ];
        yield* waiting(askName, cycle, `${title}: ${rejection ?? ""}`.slice(0, 500), choices);
        const answer = yield* ask(askName, { title, kind: "dispatcher-failed", data: { reason: rejection ?? "" }, choices, timeout: "7 days" });
        if (Option.isNone(answer) || answer.value.choice === "stop") return yield* halt(cycle, `the dispatcher could not run: ${rejection ?? ""}`.slice(0, 500));
        continue;
      }
      if (selected === undefined) {
        // Two rejected selections use up the cycle.
        queued.push(noteOf(`progress-${cycle}`, cycle, { kind: "dispatch-rejected", reason: rejection ?? "" }));
        continue;
      }

      // -- final phase: nothing is pending ---------------------------------------------------------
      if (selected === null) {
        // Retry only a timed-out council. Journal both passes independently so
        // resuming never grants another automatic retry for the same final phase.
        const ignoredState = async () => (await ignoredDigest(setup.worktree, {
          records: backlog.records ?? [], reviewCachePaths: payload.reviewCachePaths ?? [],
        }))?.digest ?? null;
        const cleanHead = async () => {
          await onBranch(setup.worktree, setup.branch);
          return await headSha(setup.worktree) === head && await status(setup.worktree) === "";
        };
        const verifyBranch = (prefix: string, retryDigest?: string) => Effect.gen(function* () {
          const acceptance = yield* step(
            `${prefix}-acceptance`,
            { returns: Json },
            io(async () => {
              if (version === 3 && !await cleanHead()) return null;
              if (retryDigest && (await ignoredState()) !== retryDigest) return null;
              const report = await runAcceptance(setup.worktree, backlog.acceptance ?? []);
              // Checks can regenerate ignored reports. Bind the fresh result to the
              // post-check snapshot, not to the previous report's timestamp.
              const digest = version === 3 && report.passed ? await ignoredState() : null;
              return plain({
                ...report,
                ...(digest ? { digest } : {}),
                base: await mergeBase(setup.worktree, setup.baseSha),
              });
            }),
          );
          const accepted = acceptance as unknown as (Awaited<ReturnType<typeof runAcceptance>> & { base: string; digest?: string }) | null;
          if (!accepted?.passed) return { accepted, round: undefined };
          const round = reviewOn
            ? yield* Council.round(`${prefix}-review`, {
                project: setup.repo,
                checkout: setup.worktree,
                briefDir: ralphDir,
                providerPrompts,
                reportDeadline: version === 3,
                target: { kind: "diff", reference: `branch ${setup.branch}`, base: accepted.base },
                brief: Brief.finalReview(context, backlog),
                members: finalMembers,
                synthesizer: models.review.synthesizer ?? undefined,
                threshold: models.review.threshold,
                prior:
                  finalRounds.length > 0
                    ? Core.priorText(finalRounds, B.doneSince(backlog, lastFinal).map((task) => `- committed ${task}`).join("\n"))
                    : undefined,
              })
            : undefined;
          return { accepted, round };
        });
        let { accepted, round } = yield* verifyBranch(`final-${cycle}`);
        if (version === 3 && round?.retryableTimeout && accepted?.digest) {
          const retry = yield* verifyBranch(`final-${cycle}-retry`, accepted.digest);
          accepted = retry.accepted;
          round = retry.round ?? round;
        }
        let acceptanceProblem: string | undefined;
        let canReplan = false;
        let stale = false;
        if (!accepted) {
          stale = !(yield* step(`final-${cycle}-retry-state`, { returns: Schema.Boolean }, io(cleanHead)));
          acceptanceProblem = stale ? "HEAD or Git status changed before acceptance"
            : "ignored files changed or could not be verified before the review retry";
        } else if (!accepted.passed) {
          const failed = accepted.gates.filter((gate) => gate.status !== "pass");
          const defects = version === 3 ? failed.filter(g => g.status === "fail" && g.exit !== 126 && g.exit !== 127) : failed;
          const failures = (defects.length || accepted.mutated ? defects : failed).map((gate) => `Acceptance ${gate.id}: ${gate.status} (exit ${gate.exit})\n${gate.tail}`);
          if (accepted.mutated) failures.unshift("Acceptance: the commands changed files; they must not write");
          if (version === 3 && !accepted.mutated && !defects.length) {
            canReplan = true;
            acceptanceProblem = failures.join("\n");
          } else {
            backlog = yield* saved(`final-${cycle}-gaps`, (current) => B.recordFinalGaps(current, failures));
            queued.push(noteOf(`progress-${cycle}`, cycle, { kind: "final-gaps", source: "acceptance commands", gaps: failures }));
            continue;
          }
        }
        if (round && round.verdict !== "incomplete") {
          finalRounds.push(round);
          lastFinal = cycle;
          backlog = B.addFollowUps(backlog, Core.followUps(round));
        }
        // Only reuse checks when the snapshot is available. The post-call
        // check is authoritative even on replay of a journaled preflight.
        let reuse = false;
        if (version === 3 && !acceptanceProblem) {
          const evidence = yield* step(
            `final-${cycle}-evidence`, { returns: Schema.String }, io(async () => {
              if (!await cleanHead()) return "dirty";
              return accepted?.digest && await ignoredState() === accepted.digest ? "verified" : "independent";
            }),
          );
          reuse = evidence === "verified";
          if (evidence === "dirty") {
            stale = true;
            acceptanceProblem = "checkout changed after acceptance (HEAD or Git status)";
          }
        }
        const compliance = acceptanceProblem ? undefined : yield* callAgent(`final-${cycle}-compliance`, {
          project: setup.repo,
          workspace,
          interactionMode: "plan",
          model: models.compliance,
          title: `ralph ${setup.specId}: compliance ${cycle}`,
          brief: Brief.compliance(reuse && accepted
            ? { ...context, acceptance: { head, gates: accepted.gates } }
            : context, backlog, presentation(models.compliance)),
          returns: Compliance,
          timeout: "1 hour",
        });
        const ignoredChange = "ignored files changed after acceptance or could not be verified";
        const dirty = !compliance ? "" : yield* step(
          `final-${cycle}-check`,
          { returns: Schema.String },
          io(async () => {
            if (version === 3) {
              const changed = reuse && await ignoredState() !== accepted?.digest;
              if (!await cleanHead()) return "checkout changed after acceptance (HEAD or Git status)";
              return changed ? ignoredChange : "";
            }
            const moved = (await headSha(setup.worktree)) === head ? "" : `HEAD moved from ${head}\n`;
            const changed = moved + (await status(setup.worktree));
            if (changed !== "") await resetToHead(setup.worktree, setup.branch, head);
            return changed;
          }),
        );

        if (version === 3 && dirty) stale = dirty !== ignoredChange;
        const checked =
          !compliance ? { invalid: acceptanceProblem! }
          : compliance.outcome === "failed"
            ? { invalid: `compliance failed: ${compliance.reason}` }
            : dirty !== ""
              ? { invalid: `the checkout changed during the final phase:\n${dirty}` }
              : complianceGaps(compliance.value as ComplianceReport);
        const problems = [
          ...(version === 3 && dirty && compliance?.outcome === "failed" ? [dirty] : []),
          ...(round?.verdict === "incomplete" ? [`review: ${round.reason}`] : []),
          ...("invalid" in checked ? [checked.invalid] : []),
        ];
        const final = {
          cycle,
          review: round ? { verdict: round.verdict, reason: round.reason, table: Core.councilTable([round.scores]) } : null,
          compliance: compliance?.outcome === "done" ? (compliance.value as ComplianceReport) : null,
          followUps: backlog.followUps ?? [],
        };

        if (problems.length > 0) {
          const name = `final-decide-${cycle}`;
          const title = `ralph ${setup.specId}: the final check could not finish`;
          const choices = [
            { value: "retry", description: "Run the final phase again in the next cycle" },
            ...(canReplan ? [{ value: "replan", description: "Investigate a timeout or execution error as a possible defect", requireReason: true }] : []),
            ...(stale ? [] : [{ value: "accept", description: version === 3
              ? "Finish anyway, including any changes to ignored outputs while waiting. Inspect them first."
              : "Finish the run as complete anyway", requireReason: true }]),
            { value: "stop", description: "End the run here" },
          ];
          yield* waiting(name, cycle, `${title}: ${problems.join("; ")}`, choices);
          const answer = yield* ask(name, { title, kind: "final-incomplete", data: { problems, final }, choices, timeout: "7 days" });
          const choice = Option.isNone(answer) ? "stop" : answer.value.choice;
          if (choice === "stop") return yield* halt(cycle, `final check incomplete: ${problems.join("; ")}`.slice(0, 500), version === 3);
          if (version === 3) {
            const safe = yield* step(`final-${cycle}-resume`, { returns: Schema.Boolean },
              io(cleanHead));
            if (!safe || (stale && choice === "accept")) {
              return yield* halt(cycle, "Checkout changed. Preserved the work for inspection.", true);
            }
          }
          if (choice === "replan" && canReplan && Option.isSome(answer)) {
            const gaps = [`Investigate acceptance failure: ${answer.value.reason}\n${acceptanceProblem}`];
            backlog = yield* saved(`final-${cycle}-gaps`, current => B.recordFinalGaps(current, gaps));
            queued.push(noteOf(`progress-${cycle}`, cycle, { kind: "final-gaps", source: "acceptance commands", gaps }));
            continue;
          }
          if (choice === "accept") {
            const reason = Option.isSome(answer) ? (answer.value.reason ?? "") : "";
            return yield* done("complete", cycle, { ...final, acceptedBy: `a person: ${reason}`, problems });
          }
          continue;
        }

        const gaps = [
          ...(round?.verdict === "revise" ? Core.includedFindings(round).map((text) => `Review ${text}`) : []),
          ...(round?.verdict === "conflict" ? [`Review: ${round.reason}`] : []),
          ...("gaps" in checked ? checked.gaps : []),
        ];
        if (gaps.length === 0) return yield* done("complete", cycle, final);
        backlog = yield* saved(`final-${cycle}-gaps`, (current) => B.recordFinalGaps(current, gaps));
        queued.push(noteOf(`progress-${cycle}`, cycle, { kind: "final-gaps", source: "final review and compliance", gaps }));
        continue;
      }
      const id = selected;
      {
        const task = B.find(backlog, id)!;
        queued.push(
          noteOf(`progress-${cycle}-selected`, cycle, {
            kind: "selected",
            task: { id, title: task.title, gates: task.gates.map((gate) => gate.id) },
          }),
        );
      }

      // -- worker attempts on the selected task: gates, then the council, then the commit --------
      let end: B.CycleEnd | "done" = "gaps";
      let endReason = `no attempt finished the task in ${maxAttempts} attempts`;
      let endFinding: string | undefined;
      let thread: Parameters<typeof agent>[1]["thread"];
      let previous: B.WorkerResult | undefined;
      let diagnosis = "";
      // When this task's work began: the dispatcher's applied answer was written just before it.
      // The review lists the ignored files changed since, since a task may keep its output there.
      let since: number | null | undefined;
      let repair: Repair | null = null;
      let repairFindings = "";
      let repairs = 0;
      let attempts = 0;
      let lastGates: Progress.Gate[] = [];
      let timeoutRetried = false;
      let regateFailure: string | undefined;
      const rounds: Council.RoundResult[] = [];
      // The files out of git this task may write, saved so a discarded cycle puts them back too.
      const recordsDir = join(ralphDir, `${setup.specId}.records`);
      yield* step(
        `records-${cycle}`,
        { returns: Json },
        io(async () => plain(await saveRecords(setup.worktree, backlog.records ?? [], recordsDir))),
      );
      for (let attempt = 1; attempt <= maxAttempts + repairs; attempt++) {
        attempts = attempt;
        const name = `worker-${cycle}-${attempt}`;
        // Only a council repair changes effort. Gate retries and technical reviews keep it.
        const effort = "repairEfforts" in models && repairFindings ? models.repairEfforts?.[repairs - 1] : undefined;
        if (thread && effort) {
          const { threadId } = thread;
          yield* step(
            `effort-${cycle}-${repairs}`,
            { returns: Schema.String },
            io(() => configureEffort(setup.repo, threadId, models.worker, effort)),
          );
        }
        const worker = yield* alongside(callAgent(
          name,
          thread && previous
            ? {
                thread,
                brief: (repairFindings
                  ? Brief.repair(attempt, repairFindings, version)
                  : Brief.retry(attempt, previous, diagnosis)) + (version === 3 ? `\n\n${Brief.updateEvidence}` : ""),
                returns: WorkerResult,
                timeout: "4 hours",
              }
            : {
                project: setup.repo,
                workspace,
                runtimeMode: "full-access",
                model: models.worker,
                title: `ralph ${setup.specId}: ${id}`,
                brief: Brief.worker(context, backlog, B.find(backlog, id)!, presentation(models.worker)),
                returns: WorkerResult,
                timeout: "4 hours",
              },
        ));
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

        const guarded = version === 3 && reviewOn;
        const taskGates = (name: string, task: B.Task, complete: boolean) => step(
          name,
          { returns: Json },
          io(async () => {
            await uncommitTo(setup.worktree, setup.branch, head);
            const report = await runGates(setup.worktree, task, complete);
            if (!guarded || !complete || report.mutated || report.gates.some(g => g.status !== "pass")) return plain(report);
            const state = await checkoutState(setup.worktree);
            const tree = await commitTree(setup.worktree).catch(() => null);
            return plain({ ...report, state: { ...state, tree } });
          }),
        ).pipe(Effect.map(value => value as unknown as B.GateReport & { state?: CheckoutState }));
        const report = yield* taskGates(`gates-${cycle}-${attempt}`, B.find(backlog, id)!, previous.status === "complete");
        lastGates = (report.gates ?? []).map((gate) => ({ id: gate.id, status: gate.status }));
        const settled = B.recordAttempt(backlog, id, previous, report);
        backlog = yield* saved(`settle-${cycle}-${attempt}`, () => settled.backlog);
        queued.push(
          noteOf(`progress-${cycle}-${attempt}-gates`, cycle, {
            kind: "gates",
            task: id,
            attempt,
            gates: lastGates,
            metric: report.metric?.value ?? null,
            next: settled.ready
              ? reviewOn ? "review" : "commit"
              : settled.stalled ? "stall" : previous.status === "gaps" || attempt >= maxAttempts + repairs ? "end" : "retry",
          }),
        );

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
        let gated = report.state;
        let reviewed = gated;
        let refusals = 0;
        const commit = (note?: string) => {
          const name = `commit-${cycle}-${attempt}`;
          const scores = rounds.map((round) => round.scores.map(({ member, scores }) => ({ member, scores })));
          return step(
            refusals ? `${name}-retry-${refusals}` : name,
            { returns: Json },
            io(async () => {
              const message = B.commitMessage(task, previous);
              const noted = note ? B.noteReview(backlog, id, cycle, "review-note", note) : backlog;
              const result = (sha: string) => plain(B.markCommitted(noted, id, cycle, sha, scores));
              let recovered: string | undefined;
              if (guarded) {
                await onBranch(setup.worktree, setup.branch);
                if (!reviewed) throw new Error("Missing checkout state before commit");
                const current = await headSha(setup.worktree);
                if (current === head) {
                  if (gated?.ignoredDigest && (await ignoredDigest(setup.worktree, {
                    records: backlog.records ?? [], reviewCachePaths: payload.reviewCachePaths ?? [],
                  }))?.digest !== gated.ignoredDigest) return null;
                  if (differs(reviewed, await checkoutState(setup.worktree))) {
                    // A crash after add can move reviewed files from the untracked list into the index.
                    if (!reviewed.tree || await commitTree(setup.worktree, true).catch(() => null) !== reviewed.tree) return null;
                  }
                } else {
                  // Git and the backlog can both be ahead of the journal after a crash.
                  const saved = await B.load(setup.worktree, setup.specId, backlog.specDigest);
                  const { bytes } = await readGit(setup.worktree, ["show", "-s", "--format=%P%n%T%n%B", current],
                    { env: { GIT_NO_REPLACE_OBJECTS: "1" } });
                  const [parents, tree, ...body] = bytes.toString().split("\n");
                  const matches = parents === head && (!reviewed.tree || tree === reviewed.tree)
                    && await status(setup.worktree) === "";
                  if (B.find(saved, id)?.status === "done") {
                    const expected = result(current);
                    if (matches && isDeepStrictEqual(saved, expected)) return expected;
                    throw new Error("Saved task commit does not match the checkout");
                  }
                  // Before save, only the reviewed tree and intended message can identify the commit.
                  if (!matches || !reviewed.tree || body.join("\n").trim() !== message
                    || !isDeepStrictEqual(saved, plain(settled.backlog))) return null;
                  recovered = current;
                }
              }
              const next = result(recovered ?? await commitAll(setup.worktree, setup.branch, message));
              await B.save(setup.worktree, next);
              return next;
            }),
          ).pipe(Effect.map((value) => value as unknown as B.Backlog | null));
        };
        let committed = reviewOn ? null : yield* commit();
        review: while (reviewOn) {
          const index = rounds.length + 1;
          if (since === undefined) {
            since = yield* step(
              `review-since-${cycle}`,
              { returns: Schema.NullOr(Schema.Number) },
              io(async () => (await stat(archiveOf(cycle)).catch(() => undefined))?.mtimeMs ?? null),
            );
          }
          const claim = version === 3
            ? `Author's claim for worker attempt ${attempt}${rounds.at(-1)?.verdict === "incomplete" ? " (technical retry of the same attempt)" : ""}:\n${previous.work}`
            : "";
          const prefix = `review-${cycle}-${index}`;
          const input: Council.RoundInput = {
            project: setup.repo,
            checkout: setup.worktree,
            briefDir: ralphDir,
            providerPrompts,
            reportDeadline: version === 3,
            target: {
              kind: "diff",
              reference: `task ${id} (${task.title}) on ${setup.branch}`,
              base: version === 3 ? head : "HEAD",
              ...(since === null ? {} : { ignoredSince: since }),
            },
            brief: Brief.review(context, backlog, task, index === 1 ? claim : ""),
            members: models.review.members,
            synthesizer: models.review.synthesizer ?? undefined,
            threshold: models.review.threshold,
            prior: index === 1 ? undefined : version === 3
              ? Core.taskPrior(rounds, claim)
              : Core.priorText(rounds, previous.work),
          };
          let round: Council.RoundResult;
          if (version === 3) {
            if (!gated) throw new Error("Missing gate checkout state before review");
            ({ round, repair, reviewed } = yield* alongside(taskRound(prefix, input, {
              branch: setup.branch, head, attempt, cycle, index, task, backlog, repair, gated,
              reviewCachePaths: payload.reviewCachePaths ?? [],
            })));
          } else {
            round = yield* alongside(Council.round(prefix, input));
          }
          const beforeReview = backlog;
          rounds.push(round);
          if (version === 2 || round.verdict !== "incomplete") {
            backlog = B.addFollowUps(backlog, Core.followUps(round));
          }
          if (round.verdict === "admit" || round.verdict === "contested") {
            committed = yield* commit(round.verdict === "contested" ? round.reason : undefined);
            if (!committed) {
              refusals++;
              backlog = beforeReview;
              round = { ...round, verdict: "incomplete", reason: "checkout changed after review" };
              rounds[index - 1] = round;
            }
          }
          queued.push(
            noteOf(`progress-${cycle}-review-${index}`, cycle, {
              kind: "review",
              task: id,
              round: index,
              verdict: round.verdict,
              reason: round.reason,
              scores: round.scores.map(({ member, scores }) => ({ member, scores: { ...scores } })),
            }),
          );
          if (committed || round.verdict !== "incomplete") break;
          if (version === 3 && round.retryableTimeout && reviewed && !timeoutRetried) {
            timeoutRetried = true;
            const expected = reviewed;
            // Never uncommit or adopt an edit on an automatic retry. Recheck inside
            // the regate step itself so a pause before it cannot stale the guard.
            const again = yield* step(
              `regate-${cycle}-${index}-auto`,
              { returns: Json },
              io(async () => {
                const intact = () => canRetryReview(
                  setup.worktree, setup.branch, expected, backlog.records ?? [], payload.reviewCachePaths ?? [],
                ).catch(() => false);
                if (!await intact()) return null;
                const result = await runGates(setup.worktree, task, true);
                const ignored = await ignoredDigest(setup.worktree, {
                  records: backlog.records ?? [], reviewCachePaths: payload.reviewCachePaths ?? [],
                });
                const live = await checkoutState(setup.worktree);
                return plain({ ...result, digest: ignored?.digest ?? null,
                  mutated: result.mutated || !live.untrackedHash || differs(expected, live) });
              }),
            ).pipe(Effect.map(value => value as unknown as (B.GateReport & { digest: string | null }) | null));
            if (again) lastGates = again.gates.map(({ id, status }) => ({ id, status }));
            const failed = again?.gates.filter(gate => gate.status !== "pass");
            if (again?.digest && !again.mutated && !failed?.length) {
              gated = { ...expected, ignoredDigest: again.digest };
              continue review;
            }
            const why = !again?.digest || again.mutated ? "could not verify an unchanged checkout"
              : `gates failed: ${failed?.map(gate => `${gate.id} ${gate.status}`).join(", ")}`;
            round = { ...round, reason: `${round.reason}. Automatic retry stopped: ${why}` };
          }
          // A pause after a human admission can invalidate the regate too.
          for (let decision = 1; ; decision++) {
            const suffix = decision === 1 ? "" : `-${decision}`;
            const askName = `review-decide-${cycle}-${index}${suffix}`;
            const title = `ralph ${setup.specId}: review of ${id} could not finish`;
            const choices = [
              { value: "retry", description: "Run the review round again" },
              { value: "admit", description: "Commit the task without a complete review", requireReason: true },
              { value: "discard", description: "Drop this attempt and go back to the dispatcher" },
              { value: "stop", description: "End the run here" },
            ];
            yield* waiting(askName, cycle, `${title}: ${round.reason}`, choices);
            const answer = yield* ask(askName, {
              title,
              kind: "review-incomplete",
              data: { task: id, reason: round.reason, scores: round.scores, threads: round.threads },
              choices,
              timeout: "7 days",
            });
            const choice = Option.isNone(answer) ? "stop" : answer.value.choice;
            if (choice === "stop") return yield* halt(cycle, `${id}: review incomplete. ${round.reason}`.slice(0, 500));
            if (choice === "discard") break review;
            const again = yield* taskGates(`regate-${cycle}-${index}${suffix}`, task, true);
            lastGates = again.gates.map((gate) => ({ id: gate.id, status: gate.status }));
            const failed = again.gates.filter((gate) => gate.status !== "pass");
            if (again.mutated || failed.length > 0) {
              regateFailure = `after the review, the gates ${again.mutated ? "changed files" : `failed: ${failed.map((gate) => `${gate.id} ${gate.status}`).join(", ")}`}`;
              break review;
            }
            gated = again.state;
            if (choice !== "admit") continue review;
            reviewed = gated;
            const note = `admitted by a person after an incomplete review (${round.reason}): ${Option.isSome(answer) ? (answer.value.reason ?? "") : ""}`;
            committed = yield* commit(note);
            if (committed) break review;
            refusals++;
            round = { ...round, reason: "checkout changed after the gates ran again" };
          }
        }

        if (committed) {
          backlog = committed;
          trusted = B.find(backlog, id)!.commit;
          end = "done";
          break;
        }

        const last = rounds[rounds.length - 1];
        if (last.verdict === "conflict") {
          // No repair can satisfy it: the task's definition has to change.
          end = "conflict";
          endReason = last.reason;
          endFinding = `${id}: the review found the task cannot be done as defined. ${last.reason}`;
          break;
        }
        if (last.verdict === "revise" && repairs < maxRepairs) {
          repairs++;
          repairFindings = Core.repairText(last);
          backlog = B.noteReview(backlog, id, cycle, "review-revise", last.reason);
          continue;
        }
        if (last.verdict === "revise") {
          end = "rejected";
          endReason = `the review still found problems after ${repairs} repair(s)`;
          endFinding = `${id}: the review still found problems after ${repairs} repair(s):\n${Core.repairText(last)}`;
        } else {
          end = "failed";
          endReason = regateFailure ?? `the review could not finish and the attempt was discarded: ${last.reason}`;
        }
        break;
      }
      const outcome = (): Progress.Event => {
        const task = B.find(backlog, id)!;
        return {
          kind: "task",
          task: {
            id,
            title: task.title,
            end,
            attempts,
            repairs,
            ...(task.commit && end === "done" ? { commit: task.commit } : {}),
            ...(end === "done" ? {} : { reason: endReason }),
            gates: lastGates,
            reviews: rounds.map((round) => ({
              verdict: round.verdict,
              scores: round.scores.map(({ member, scores }) => ({ member, scores: { ...scores } })),
            })),
          },
        };
      };
      if (end === "done") {
        queued.push(noteOf(`progress-${cycle}`, cycle, outcome()));
        continue;
      }

      // -- the task did not finish: drop its uncommitted work and record why -----------------
      const cycleEnd = end;
      const finding = endFinding;
      backlog = yield* step(
        `end-${cycle}`,
        { returns: Json },
        io(async () => {
          await resetToHead(setup.worktree, setup.branch, head);
          const records = await restoreRecords(setup.worktree, recordsDir);
          const put = records.restored.length + records.removed.length;
          const reason = put > 0 ? `${endReason}\n(records put back: ${records.restored.length} restored, ${records.removed.length} removed)` : endReason;
          let next = B.endCycle(backlog, id, cycle, cycleEnd, reason);
          if (finding) next = B.addFinding(next, finding);
          await B.save(setup.worktree, next);
          return plain(next);
        }),
      ).pipe(Effect.map((value) => value as unknown as B.Backlog));

      const stalls = B.find(backlog, id)!.progress.stalls;
      const question =
        cycleEnd === "blocked"
          ? { kind: "blocked", title: `ralph ${setup.specId}: ${id} is blocked` }
          : cycleEnd === "stall" && stalls >= B.DECIDE_AFTER_STALLS
            ? { kind: "needs-decision", title: `ralph ${setup.specId}: ${id} stalled ${stalls} times` }
            : undefined;
      if (question) {
        const choices = [
          { value: "replan", description: "Give the dispatcher a note and go on", requireReason: true },
          { value: "stop", description: "End the run here" },
        ];
        yield* waiting(`decide-${cycle}`, cycle, `${question.title}: ${endReason}`, choices);
        const answer = yield* ask(`decide-${cycle}`, {
          title: question.title,
          kind: question.kind,
          data: { task: B.find(backlog, id), reason: endReason },
          choices,
          timeout: "7 days",
        });
        if (Option.isNone(answer) || answer.value.choice !== "replan") {
          return yield* halt(cycle, `${id}: ${cycleEnd}. ${endReason}`.slice(0, 500));
        }
        const note = `${id}: ${answer.value.reason ?? ""}`;
        backlog = yield* saved(`human-${cycle}`, (current) => B.addHuman(current, note));
      }
      queued.push(noteOf(`progress-${cycle}`, cycle, outcome()));
    }
    // No next cycle drops a commit the last one did not earn: undo it, keeping the work to look at.
    const at = trusted;
    if (at !== undefined) yield* step("leave", { returns: Schema.Null }, io(async () => (await uncommitTo(setup.worktree, setup.branch, at), null)));
    return yield* done("partial", cycles);
  }),
);

export default [ralph(2), ralph(3), ralph(4)];
