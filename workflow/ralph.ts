// Ralph loop: dispatcher → worker → gates → commit, one task per cycle, up to maxCycles.
// Port of Pitako's /execute core without per-task review or the final phase.
//
// Start: t3 workflow start ralph --key <spec-id> --input '{"repo":"/abs/repo","spec":"specs/x.md"}'
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import * as B from "./lib/backlog.ts";
import * as Brief from "./lib/briefs.ts";
import { runGates } from "./lib/gates.ts";
import { commitAll, ensureExcluded, ensureWorktree, resetToHead, status } from "./lib/git.ts";
import { io } from "./lib/io.ts";
import { Json, Payload, Selection, Setup, WorkerResult } from "./lib/schemas.ts";

const { workflow, step, agent, ask, stop, title, tags } = T3;

const SPEC_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// The journal stores strict JSON: drop keys whose value is undefined (an optional field the
// agent left out) before a step returns its value.
const plain = <A>(value: A): A => JSON.parse(JSON.stringify(value));

// Explicit defaults: a project or server default may be a provider without plan mode (Pi), or one
// that waits on approvals, and an agent step has nobody to approve it.
const DEFAULT_DISPATCHER = {
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "high" }],
};
const DEFAULT_WORKER = {
  instanceId: "codex",
  model: "gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

// ---- workflow ------------------------------------------------------------------------------

export default workflow(
  "ralph",
  {
    version: 1,
    payload: Payload,
    asks: { blocked: "Worker blocked", "needs-decision": "Task keeps stalling" },
  },
  Effect.fn(function* (payload) {
    const maxCycles = payload.maxCycles ?? 3;
    const maxAttempts = payload.maxAttempts ?? 3;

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
          model: payload.dispatcher ?? DEFAULT_DISPATCHER,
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

      // -- worker attempts on the selected task ----------------------------------------------
      let end: B.CycleEnd | "done" = "gaps";
      let endReason = `no attempt finished the task in ${maxAttempts} attempts`;
      let thread: Parameters<typeof agent>[1]["thread"];
      let previous: B.WorkerResult | undefined;
      let diagnosis = "";
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const name = `worker-${cycle}-${attempt}`;
        const worker = yield* agent.try(
          name,
          thread && previous
            ? { thread, brief: Brief.retry(attempt, previous, diagnosis), returns: WorkerResult, timeout: "4 hours" }
            : {
                project: setup.repo,
                workspace,
                runtimeMode: "full-access",
                model: payload.worker ?? DEFAULT_WORKER,
                title: `ralph ${setup.specId}: ${id}`,
                brief: Brief.worker(context, backlog, B.find(backlog, id)!),
                returns: WorkerResult,
                timeout: "4 hours",
              },
        );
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
        const task = B.find(backlog, id)!;
        backlog = (yield* step(
          `settle-${cycle}-${attempt}`,
          { returns: Json },
          io(async () => {
            let next = settled.backlog;
            if (settled.done) {
              const sha = await commitAll(setup.worktree, `ralph(${setup.specId}): ${task.id} ${task.title}`);
              next = B.markCommitted(next, id, cycle, sha);
            }
            await B.save(setup.worktree, next);
            return plain(next);
          }),
        )) as unknown as B.Backlog;

        if (settled.done) {
          end = "done";
          break;
        }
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
