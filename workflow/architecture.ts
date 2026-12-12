// Architecture consultation. Two architects from different providers each write a plan for the
// same decision, attack each other's plan, and a strict judge verifies every attack against the
// code and writes one plan. Then both architects attack that plan, and the judge fixes it, until
// the judge accepts no blocker or major attack (at most MAX_ROUNDS rounds). Questions only a person
// can settle go to the thread that started the run, as chat, or to "Needs you" without one. The
// result is .architecture/<id>/memo.md in the checkout, announced in that thread.
//
// Start: t3 workflow start architecture --key <id> --input '{"repo":"/abs/repo","decision":"/abs/decision.md",
//   "thread":"'"$T3CODE_THREAD_ID"'"}'
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import * as A from "./lib/architecture-core.ts";
import { localAgent } from "./lib/delivery.ts";
import { ensureExcluded, fingerprint, status } from "./lib/git.ts";
import { io } from "./lib/io.ts";
import { architectureModels, readModelsFile } from "./lib/models.ts";
import { Model } from "./lib/schemas.ts";

const { workflow, step, ask, stop, title, tags } = T3;

export const MAX_ROUNDS = 5;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const Payload = Schema.Struct({
  /** Absolute path of the repository, registered as a T3 project. */
  repo: Schema.String,
  /** The decision: a Markdown file, absolute or relative to `repo`. Its name (without .md) is the id. */
  decision: Schema.String,
  /** The folder the architects read, when it is not `repo` (a worktree). */
  checkout: Schema.optional(Schema.String),
  /** The memo of an earlier consultation that this one continues. */
  previous: Schema.optional(Schema.String),
  /** Rounds of attacks on the final plan. Default and maximum 5. */
  maxRounds: Schema.optional(Schema.Number),
  authors: Schema.optional(Schema.Array(Model)),
  judge: Schema.optional(Model),
  /**
   * The thread that started the run (its T3CODE_THREAD_ID). It gets the questions as chat and is
   * told when the memo is ready. Without it, questions go to "Needs you".
   */
  thread: Schema.optional(Schema.String),
});

const Question = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  recommendation: Schema.String,
  reason: Schema.String,
});
const AuthorResult = Schema.Struct({ summary: Schema.String, questions: Schema.Array(Question) });
const AttackReport = Schema.Struct({
  findings: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(A.KINDS),
      severity: Schema.Literals(A.SEVERITIES),
      claim: Schema.String,
      evidence: Schema.String,
      fix: Schema.optional(Schema.String),
    }),
  ),
  summary: Schema.String,
});
const Judgment = Schema.Struct({
  dispositions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      decision: Schema.Literals(["accept", "reject", "uncertain"]),
      reason: Schema.String,
    }),
  ),
  summary: Schema.String,
  questions: Schema.Array(Question),
  disagreements: Schema.Array(Schema.String),
});

const ThreadReply = Schema.Struct({
  answers: Schema.Array(
    Schema.Struct({ id: Schema.String, outcome: Schema.Literals(["accepted", "answered", "deferred"]), answer: Schema.String }),
  ),
});

const Setup = Schema.Struct({
  repo: Schema.String,
  checkout: Schema.String,
  id: Schema.String,
  decisionPath: Schema.String,
  decisionText: Schema.String,
  previous: Schema.NullOr(Schema.Struct({ path: Schema.String, text: Schema.String })),
  codegraph: Schema.Boolean,
  dir: Schema.String,
  before: Schema.String,
});
const Models = Schema.Struct({ authors: Schema.Array(Model), judge: Model });

const absolute = (base: string, path: string) => (isAbsolute(path) ? path : join(base, path));
const nonEmpty = async (path: string) => ((await stat(path).catch(() => undefined))?.size ?? 0) > 0;

type AgentResult = { outcome: "done"; value: unknown; thread: { threadId: string } } | { outcome: "failed"; reason: string; thread?: { threadId: string } };

export default workflow(
  "architecture",
  { version: 1, payload: Payload, asks: { question: "Design question" } },
  Effect.fn(function* (payload) {
    const setup = yield* step(
      "setup",
      { returns: Setup },
      io(async () => {
        const repo = resolve(payload.repo);
        const checkout = resolve(payload.checkout ?? repo);
        const decisionPath = absolute(repo, payload.decision);
        const id = basename(decisionPath).replace(/\.md$/, "");
        if (!ID.test(id)) throw new Error(`decision id "${id}" must match ${ID}`);
        const decisionText = await readFile(decisionPath, "utf8");
        const previousPath = payload.previous ? absolute(repo, payload.previous) : null;
        const previous = previousPath ? { path: previousPath, text: await readFile(previousPath, "utf8") } : null;
        await ensureExcluded(checkout, ".architecture/");
        const dir = join(checkout, ".architecture", id);
        // An earlier consultation with the same id keeps its files, under a dated name.
        if (existsSync(dir)) await rename(dir, `${dir}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
        await mkdir(dir, { recursive: true });
        return {
          repo,
          checkout,
          id,
          decisionPath,
          decisionText,
          previous,
          codegraph: existsSync(join(checkout, ".codegraph")),
          dir,
          before: await fingerprint(checkout),
        };
      }),
    );
    const models = yield* step(
      "models",
      { returns: Models },
      io(async () => JSON.parse(JSON.stringify(architectureModels(await readModelsFile(), payload)))),
    );
    if (models.authors.length !== 2) return yield* stop(`architecture needs exactly 2 authors; got ${models.authors.length}`);
    yield* title(`architecture ${setup.id}`);
    yield* tags(["architecture"]);

    const callAgent = localAgent(setup.dir);
    const maxRounds = Math.min(Math.max(1, Math.floor(payload.maxRounds ?? MAX_ROUNDS)), MAX_ROUNDS);
    const context: A.Context = {
      id: setup.id,
      decisionPath: setup.decisionPath,
      decisionText: setup.decisionText,
      ...(setup.previous ? { previous: setup.previous } : {}),
      codegraph: setup.codegraph,
    };
    const workspace =
      setup.checkout === setup.repo ? {} : { workspace: { type: "existing_worktree" as const, worktreePath: setup.checkout } };
    const labels = models.authors.map((model) => model.model);
    const planPaths = labels.map((label, index) => join(setup.dir, `plan-${index + 1}-${A.slug(label)}.md`));
    const planPath = join(setup.dir, "plan.md");
    const memoPath = join(setup.dir, "memo.md");
    const fresh = (model: typeof Model.Type, name: string) => ({
      project: setup.repo,
      ...workspace,
      model,
      runtimeMode: "full-access" as const,
      title: `architecture ${setup.id}: ${name}`,
    });

    // The architects and the judge may write only their own files under .architecture/, which git
    // ignores. Anything else that changes the checkout stops the run; nothing is reverted, since the
    // checkout may be someone's working tree.
    const intact = (name: string) =>
      Effect.gen(function* () {
        const changed = yield* step(
          `${name}-intact`,
          { returns: Schema.String },
          io(async () => ((await fingerprint(setup.checkout)) === setup.before ? "" : (await status(setup.checkout)) || "HEAD moved")),
        );
        if (changed !== "") return yield* stop(`the checkout changed during ${name}; nothing was reverted:\n${changed}`.slice(0, 1000));
      });

    // An agent that must leave a file: one more turn in its thread if the file is missing.
    const withFile = (name: string, result: AgentResult, path: string, returns: Schema.Top) =>
      Effect.gen(function* () {
        if (result.outcome !== "done") return result;
        if (yield* step(`${name}-file`, { returns: Schema.Boolean }, io(() => nonEmpty(path)))) return result;
        const again = (yield* callAgent(`${name}-retry`, {
          thread: result.thread,
          brief: A.retryFileBrief(path),
          returns,
          timeout: "1 hour",
        })) as AgentResult;
        if (again.outcome !== "done") return again;
        if (yield* step(`${name}-retry-file`, { returns: Schema.Boolean }, io(() => nonEmpty(path)))) return again;
        return { outcome: "failed" as const, reason: `nothing was written to ${path}` };
      });

    // -- 1. each architect writes a plan ----------------------------------------------------------
    const plans = (yield* Effect.all(
      models.authors.map((model, index) =>
        Effect.gen(function* () {
          const name = `plan-${index + 1}`;
          const first = (yield* callAgent(name, {
            ...fresh(model, `plan ${labels[index]}`),
            brief: A.authorBrief(context, planPaths[index]),
            returns: AuthorResult,
            timeout: "2 hours",
          })) as AgentResult;
          return yield* withFile(name, first, planPaths[index], AuthorResult);
        }),
      ),
      { concurrency: 2 },
    )) as AgentResult[];
    const failedPlan = plans.find((plan) => plan.outcome !== "done");
    if (failedPlan && failedPlan.outcome === "failed") return yield* stop(`an architect did not deliver a plan: ${failedPlan.reason}`);
    const authored = plans.map((plan) => (plan as Extract<AgentResult, { outcome: "done" }>).value as A.AuthorResult);
    const authorThreads = plans.map((plan) => (plan as Extract<AgentResult, { outcome: "done" }>).thread);
    yield* intact("plans");

    // -- 2. each attacks the other's plan ---------------------------------------------------------
    const cross = (yield* Effect.all(
      authorThreads.map((thread, index) => {
        const other = 1 - index;
        return callAgent(`cross-${index + 1}`, {
          thread,
          brief: A.crossAttackBrief(labels[other], planPaths[other]),
          returns: AttackReport,
          timeout: "1 hour",
        });
      }),
      { concurrency: 2 },
    )) as AgentResult[];
    cross.forEach((result, index) => {
      if (result.outcome === "done") authorThreads[index] = result.thread;
    });
    const crossAttacks = cross.flatMap((result, index) =>
      A.numberAttacks(
        `x${index + 1}`,
        labels[index],
        `plan of ${labels[1 - index]}`,
        result.outcome === "done" ? (result.value as A.AttackReport) : null,
      ),
    );
    yield* intact("cross-attacks");

    // -- 3. the judge verifies and writes the final plan -------------------------------------------
    const firstJudgment = (yield* withFile(
      "judge",
      (yield* callAgent("judge", {
        ...fresh(models.judge, `judge (${models.judge.model})`),
        brief: A.judgeBrief(
          context,
          planPath,
          authored.map((result, index) => ({ label: labels[index], path: planPaths[index], summary: result.summary, questions: result.questions })),
          crossAttacks,
        ),
        returns: Judgment,
        timeout: "2 hours",
      })) as AgentResult,
      planPath,
      Judgment,
    )) as AgentResult;
    if (firstJudgment.outcome !== "done") return yield* stop(`the judge did not deliver a plan: ${firstJudgment.reason}`);
    let judgeThread = firstJudgment.thread;
    let judgment = firstJudgment.value as A.Judgment;
    const silent = (results: AgentResult[]) =>
      results.flatMap((result, index) => (result.outcome === "done" ? [] : [`${labels[index]} did not answer: ${result.reason}`]));
    const crossSilent = silent(cross);
    const rounds: Array<{ name: string; settled: A.Settled[] }> = [
      {
        name: `Cross attacks on the two plans${crossSilent.length > 0 ? ` (${crossSilent.join("; ")})` : ""}`,
        settled: A.settle(crossAttacks, judgment.dispositions),
      },
    ];
    const answers: A.Answer[] = [];
    yield* intact("judge");

    // Questions only a person can settle: in the starting thread's chat when there is one, else one
    // at a time in "Needs you". The judge then updates the plan.
    const starter = payload.thread === undefined ? undefined : { threadId: payload.thread };
    const inNeedsYou = (batch: number, questions: ReadonlyArray<A.Question>) =>
      Effect.gen(function* () {
        const got: A.Answer[] = [];
        for (const [index, question] of questions.entries()) {
          const answer = yield* ask(`question-${batch}-${index + 1}`, {
            title: `architecture ${setup.id}: ${question.question}`.slice(0, 300),
            kind: "question",
            data: { ...question, plan: planPath },
            choices: [
              { value: "accept", description: `Recommended: ${question.recommendation}` },
              { value: "answer", description: "Answer differently; write the answer as the reason", requireReason: true },
              { value: "defer", description: "Leave it open; the plan stays safe without it" },
            ],
            timeout: "7 days",
          });
          const choice = Option.isSome(answer) ? answer.value.choice : "defer";
          got.push({
            id: question.id,
            question: question.question,
            outcome: choice === "accept" ? "accepted" : choice === "answer" ? "answered" : "deferred",
            answer:
              choice === "accept" ? question.recommendation : Option.isSome(answer) ? (answer.value.reason ?? "") : "no answer in 7 days",
          });
        }
        return got;
      });
    const askHuman = (batch: number, questions: ReadonlyArray<A.Question>) =>
      Effect.gen(function* () {
        if (starter === undefined) return yield* inNeedsYou(batch, questions);
        // The thread asks, ends its turn, and answers from a later one: `quiet` lets it wait for the
        // human. A thread that is gone or fails hands the batch to "Needs you".
        const reply = (yield* callAgent(`questions-${batch}`, {
          thread: starter,
          brief: A.threadQuestionsBrief(setup.id, planPath, questions),
          returns: ThreadReply,
          quiet: "7 days",
          timeout: "8 days",
        })) as AgentResult;
        if (reply.outcome !== "done") return yield* inNeedsYou(batch, questions);
        return A.repliedAnswers(questions, reply.value as A.ThreadReply);
      });
    let batch = 0;
    // The judge did not take in the user's answers: its plan may contradict them.
    let answersLost = false;
    const settleQuestions = Effect.gen(function* () {
      while (judgment.questions.length > 0 && batch < 3) {
        batch++;
        const got = yield* askHuman(batch, judgment.questions);
        answers.push(...got);
        const updated = (yield* callAgent(`judge-answers-${batch}`, {
          thread: judgeThread,
          brief: A.answersBrief(planPath, got),
          returns: Judgment,
          timeout: "2 hours",
        })) as AgentResult;
        if (updated.outcome !== "done") {
          answersLost = true;
          return;
        }
        judgeThread = updated.thread;
        judgment = updated.value as A.Judgment;
      }
    });
    yield* settleQuestions;
    yield* intact("answers-0");

    // -- 4. both attack the final plan until the judge accepts nothing serious ---------------------
    // Plans one architect did not cross-attack have not survived both.
    let outcome: "complete" | "unresolved" = crossSilent.length > 0 ? "unresolved" : "complete";
    const earlier: A.Settled[] = rounds[0].settled.slice();
    for (let round = 1; round <= maxRounds; round++) {
      const reports = (yield* Effect.all(
        authorThreads.map((thread, index) =>
          callAgent(`attack-${round}-${index + 1}`, {
            thread,
            brief: A.finalAttackBrief(planPath, round, earlier),
            returns: AttackReport,
            timeout: "1 hour",
          }),
        ),
        { concurrency: 2 },
      )) as AgentResult[];
      reports.forEach((result, index) => {
        if (result.outcome === "done") authorThreads[index] = result.thread;
      });
      const attacks = reports.flatMap((result, index) =>
        A.numberAttacks(`f${round}-${index + 1}`, labels[index], "final plan", result.outcome === "done" ? (result.value as A.AttackReport) : null),
      );
      yield* intact(`attack-${round}`);
      const quiet = silent(reports);
      if (quiet.length === reports.length) {
        // No attack because nobody answered is not a plan that survived its attacks.
        rounds.push({ name: `Round ${round} on the final plan (${quiet.join("; ")})`, settled: [] });
        outcome = "unresolved";
        break;
      }
      const roundName = `Round ${round} on the final plan${quiet.length > 0 ? ` (${quiet.join("; ")})` : ""}`;
      // A plan one architect did not attack has not survived both.
      if (quiet.length > 0) outcome = "unresolved";
      if (attacks.length === 0) {
        rounds.push({ name: roundName, settled: [] });
        break;
      }
      const judged = (yield* withFile(
        `judge-${round}`,
        (yield* callAgent(`judge-${round}`, {
          thread: judgeThread,
          brief: A.finalJudgeBrief(planPath, round, attacks),
          returns: Judgment,
          timeout: "2 hours",
        })) as AgentResult,
        planPath,
        Judgment,
      )) as AgentResult;
      if (judged.outcome !== "done") {
        rounds.push({ name: `Round ${round} on the final plan (the judge did not answer: ${judged.reason})`, settled: A.settle(attacks, []) });
        outcome = "unresolved";
        break;
      }
      judgeThread = judged.thread;
      judgment = judged.value as A.Judgment;
      const settled = A.settle(attacks, judgment.dispositions);
      rounds.push({ name: roundName, settled });
      earlier.push(...settled);
      yield* settleQuestions;
      yield* intact(`judge-${round}`);
      if (A.serious(settled).length === 0) break;
      if (round === maxRounds) outcome = "unresolved";
    }
    if (answersLost) outcome = "unresolved";
    // Questions the judge still asks after the last batch were never put to the user: they stay open.
    else if (batch >= 3) answers.push(...A.repliedAnswers(judgment.questions, { answers: [] }));

    // -- memo ---------------------------------------------------------------------------------------
    yield* step(
      "memo",
      { returns: Schema.Null },
      io(async () => {
        const text = A.memo({
          id: setup.id,
          status: outcome,
          decisionPath: setup.decisionPath,
          plan: await readFile(planPath, "utf8"),
          authors: authored.map((result, index) => ({ label: labels[index], path: planPaths[index], summary: result.summary })),
          judge: models.judge.model,
          rounds,
          answers,
          disagreements: judgment.disagreements,
        });
        await writeFile(memoPath, text);
        return null;
      }),
    );
    const openQuestions = answers.filter((answer) => answer.outcome === "deferred").map((answer) => answer.question);
    // The starting thread hears the result; whether its turn succeeds does not change the run's.
    if (starter !== undefined) {
      yield* callAgent("report", {
        thread: starter,
        brief: A.reportBrief(setup.id, {
          outcome,
          memo: memoPath,
          plan: planPath,
          summary: judgment.summary,
          openQuestions,
          disagreements: judgment.disagreements,
        }),
        timeout: "2 hours",
      });
    }
    return {
      outcome,
      id: setup.id,
      memo: memoPath,
      plan: planPath,
      summary: judgment.summary,
      rounds: rounds.length - 1,
      attacks: rounds.map((round) => ({
        name: round.name,
        total: round.settled.length,
        accepted: round.settled.filter((item) => item.decision === "accept").length,
      })),
      openQuestions,
      disagreements: judgment.disagreements,
    };
  }),
);
