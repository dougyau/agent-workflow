// Ralph 4 reviews immutable commits. A repair round starts at the previous review's HEAD.
import { join } from "node:path";
import * as B from "./backlog.ts";
import * as Core from "./council-core.ts";
import { committedDiff, consult } from "./council.ts";
import { headSha, onBranch, status } from "./git.ts";
import { io } from "./io.ts";

interface Batch {
  repo: string;
  worktree: string;
  branch: string;
  base: string;
  head: string;
  specPath: string;
  backlog: B.Backlog;
  ids: readonly string[];
  final: boolean;
  members: readonly Core.ModelChoice[];
  synthesizer: Core.ModelChoice | null;
  providerPrompts: boolean;
  previous?: string;
}

function brief(input: Batch) {
  const { backlog, ids } = input;
  const scope = input.final
    ? input.previous
      ? `Verify the repairs, affected callers, dependencies and cross-batch integration. Expand beyond
the delta for concrete risks. For context use git diff ${backlog.base}..${input.head} -- <paths>.`
      : "Check the finished branch against the spec, especially integration across batches."
    : "Review only these tasks. Do not demand work assigned to later batches.\n" +
      ids.map(id => {
        const task = B.find(backlog, id)!;
        return `- ${task.id}: ${task.goal} → ${task.expectedResult} [${task.specRefs.join(", ")}]`;
      }).join("\n");
  return `${scope}
Read the relevant requirements and exclusions in ${JSON.stringify(input.specPath)}.
Consult ${JSON.stringify(B.fileOf(input.worktree, backlog.specId))} for task details, gate commands and recorded follow-ups.
${backlog.guide ?? ""}
${backlog.human.join("\n")}
${backlog.records?.length ? "Inspect required outputs outside Git: " + backlog.records.join(", ") : ""}

Scores are diagnostic. Require repairs for concrete scoped blockers and majors, including scope regressions.
Cite the explicit requirement a minor violates or leave it for follow-up. Skip nits and speculation.
Check discardedFindings in the backlog by issue, even if reworded. Keep prior discards unless you
can cite new evidence, a relevant code change since that commit or demonstrably greater impact.
A later review phase alone changes nothing. Explain any reopening in evidence and the synthesis reason.
Check deferredMinors in the backlog. Keep prior minor decisions unless new evidence or changes since
the recorded commit increase the impact. Cite what changed when reopening. Always report majors and blockers.
Ask for tests only for explicit requirements or distinct credible risks missed by existing checks.
Prefer existing evidence and focused checks. Avoid heavy builds and shared writes. Check disk space before building.
Use private disk-backed scratch outside the checkout, never /tmp, and clean it on exit. Report sandbox limits.`;
}

export const batchReview = (prefix: string, input: Batch) =>
  Effect.gen(function* () {
    const { worktree, base, head } = input;
    const changed = async () => {
      await onBranch(worktree, input.branch);
      return await headSha(worktree) !== head || await status(worktree) !== "";
    };
    const range = `${base}..${head}`;
    const material = yield* T3.step(`${prefix}-prepare`, { returns: Schema.String }, io(async () => {
      if (await changed()) throw new Error(`Expected a clean checkout at ${head} before review`);
      return committedDiff(worktree, range);
    }));

    const result = yield* consult(prefix, {
      project: input.repo, checkout: worktree, briefDir: join(worktree, ".ralph"),
      target: { kind: "diff", reference: `${input.branch} ${range}` },
      brief: brief(input), members: input.members, synthesizer: input.synthesizer ?? undefined,
      providerPrompts: input.providerPrompts, threshold: null, reportDeadline: true,
      prior: input.previous ? { taskHistory: `Verify these fixes and review the repair delta:\n${input.previous}` } : undefined,
    }, material, changed);
    return {
      verdict: result.verdict,
      scores: result.scores,
      reason: result.reason,
      fixes: Core.includedFindings(result),
      followUps: Core.followUps(result),
      // A batch can discard integration work solely because it belongs to a later task.
      discarded: !input.final ? [] : Core.withDecision(result, "discard").flatMap(({ finding, disposition: d }) => {
        if (/^duplicate of /i.test(d.reason) || !d.reason.trim()) return [];
        if (d.deferredMinor && d.classification === "scoped-defect" && d.requirement?.trim() && d.followUp?.trim()) return [];
        const { claim, file, evidence } = finding;
        return [{ head, claim, ...(file ? { file } : {}), evidence, classification: d.classification, reason: d.reason }];
      }),
      deferredMinors: result.dispositions.flatMap(d => {
        if (!d.deferredMinor || d.decision !== "discard" || d.classification !== "scoped-defect"
          || !d.reason.trim() || !d.requirement?.trim() || !d.followUp?.trim()) return [];
        return [{ head, requirement: d.requirement.trim(), issue: d.followUp.trim(), reason: d.reason }];
      }),
      retryable: !!result.retryableTimeout,
    };
  });
