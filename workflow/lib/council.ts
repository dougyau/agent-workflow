// One council round as workflow primitives: members in parallel, then a synthesis.
// Call it from a workflow body with a unique `prefix` per round; it names its steps after it.
import * as Core from "./council-core.ts";
import { deliver, messageLimit } from "./delivery.ts";
import { runCommand } from "./exec.ts";
import { fingerprint, ignoredChanges } from "./git.ts";
import { io } from "./io.ts";

const { agent, step } = T3;

const Finding = Schema.Struct({
  dimension: Schema.Literals(["completeness", "correctness", "scope"]),
  severity: Schema.Literals(["blocker", "major", "minor", "nit"]),
  file: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
  claim: Schema.String,
  evidence: Schema.String,
  fix: Schema.optional(Schema.String),
});

export const Scores = Schema.Struct({
  completeness: Schema.Number,
  correctness: Schema.Number,
  scope: Schema.Number,
});

export const MemberReport = Schema.Struct({
  scores: Schema.NullOr(Scores),
  summary: Schema.String,
  findings: Schema.Array(Finding),
});

const synthesisSchema = (batch: boolean) => Schema.Struct({
  dispositions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      decision: Schema.Literals(["include", "discard", "uncertain"]),
      classification: Schema.Literals(["scoped-defect", "related-improvement", "out-of-scope", "uncertain"]),
      requirement: Schema.NullOr(Schema.String),
      reason: Schema.String,
      followUp: Schema.optional(Schema.NullOr(Schema.String)),
      ...(batch ? { deferredMinor: Schema.optional(Schema.Boolean) } : {}),
    }),
  ),
  conflict: Schema.NullOr(Schema.String),
  summary: Schema.String,
});

export const Synthesis = synthesisSchema(false);
const BatchSynthesis = synthesisSchema(true);

export const Target = Schema.Struct({
  kind: Schema.Literals(["diff", "plan", "solution", "codebase"]),
  /** What is reviewed, in words: "branch ralph/x working tree", "specs/x.md". */
  reference: Schema.String,
  /** diff: the ref the checkout is compared with (uncommitted changes included). Default HEAD. */
  base: Schema.optional(Schema.String),
  /** Other kinds: the text to review, or the paths to read. */
  material: Schema.optional(Schema.String),
  /** diff: also list files git ignores that changed after this time (epoch ms). */
  ignoredSince: Schema.optional(Schema.Number),
});

const Prepared = Schema.Struct({ material: Schema.String, before: Schema.String });
const Checked = Schema.Struct({ mutated: Schema.Boolean });

const MAX_DIFF = 60_000;

const git = async (cwd: string, args: string[]) => {
  const result = await runCommand("git", args, { cwd, timeoutMs: 60_000, maxOutput: MAX_DIFF * 2 });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} exited ${result.code}: ${result.stderr}`);
  return result.stdout;
};

/** The committed range is also enough to retrieve the patch when it won't fit inline. */
export const committedDiff = async (checkout: string, range: string) => {
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", range, "--"];
  const diff = await git(checkout, args);
  return diff.length > MAX_DIFF ? `Read the full patch with git ${args.join(" ")}` : `\`\`\`diff\n${diff}\n\`\`\``;
};

/**
 * The diff of the checkout against `base`, untracked files listed, or a stat when it is too big.
 * With `ignoredSince`, also the ignored files that changed since then: work kept out of git.
 */
export const diffMaterial = async (checkout: string, base: string, ignoredSince?: number, untrackedList?: string) => {
  const diff = await git(checkout, ["diff", "--no-color", base]);
  const untracked = untrackedList ?? (await git(checkout, ["ls-files", "--others", "--exclude-standard"])).trim();
  const ignored = ignoredSince === undefined ? [] : await ignoredChanges(checkout, ignoredSince);
  const extra =
    (untracked ? `\n\nUntracked files (read them in the checkout):\n${untracked}` : "") +
    (ignored.length > 0
      ? `\n\nFiles git ignores that changed during this work. They are part of the change when the task ` +
        `or the spec keeps its output out of git; read them in the checkout:\n${ignored.join("\n")}`
      : "");
  if (diff.length <= MAX_DIFF) return `\`\`\`diff\n${diff}\n\`\`\`${extra}`;
  const stat = await git(checkout, ["diff", "--stat", base]);
  return `The diff is too large to include. Read it with \`git diff ${base}\` in the checkout.\n\n\`\`\`\n${stat}\n\`\`\`${extra}`;
};

export interface RoundInput {
  readonly providerPrompts?: boolean;
  readonly reportDeadline?: boolean;
  /** Registered T3 project (id or folder) the agents run in. */
  readonly project: string;
  /** The folder reviewed: the project root, or one of its worktrees. */
  readonly checkout: string;
  readonly briefDir?: string;
  readonly target: Core.Target;
  readonly brief: string;
  readonly members: ReadonlyArray<Core.ModelChoice>;
  readonly synthesizer?: Core.ModelChoice;
  /** Committed Ralph batches use findings alone, with diagnostic scores. */
  readonly threshold: number | null;
  /** For a round after fixes: what earlier rounds admitted, discarded and what changed since. */
  readonly prior?: Core.Prior;
}

export interface RoundResult {
  readonly verdict: Core.Verdict;
  /** All missing answers hit T3's turn deadline, with no other fault or checkout mutation. */
  readonly retryableTimeout?: true;
  readonly reason: string;
  readonly scores: ReadonlyArray<Core.MemberScore>;
  readonly findings: ReadonlyArray<Core.NumberedFinding>;
  readonly dispositions: ReadonlyArray<Core.Disposition>;
  readonly summary: string;
  /** Thread ids per member (and synthesis), to open them from the run. */
  readonly threads: Readonly<Record<string, string>>;
}

export const round = (prefix: string, input: RoundInput) =>
  Effect.gen(function* () {
    const target = input.target;

    const prepared = yield* step(
      `${prefix}-prepare`,
      { returns: Prepared },
      io(async () => ({
        material:
          target.kind === "diff"
            ? await diffMaterial(input.checkout, target.base ?? "HEAD", target.ignoredSince)
            : (target.material ?? ""),
        before: await fingerprint(input.checkout),
      })),
    );

    return yield* consult(prefix, input, prepared.material, async () => (await fingerprint(input.checkout)) !== prepared.before);
  });

export const memberMessage = (input: RoundInput, material: string, member: Core.ModelChoice) =>
  Core.memberBrief({ ...input, members: input.members.length, material }, input.providerPrompts ? member.instanceId : undefined);

export const consult = (
  prefix: string, input: RoundInput, material: string, changed: () => Promise<boolean>,
  synthesisBudget?: { limit: number; description: string },
) =>
  Effect.gen(function* () {
    const workspace =
      input.checkout === input.project ? {} : { workspace: { type: "existing_worktree" as const, worktreePath: input.checkout } };
    const target = input.target;
    const labels = input.members.map(Core.labelOf);
    const messages: string[] = [];
    for (const [index, member] of input.members.entries()) {
      // Generic rounds share a single delivery step, including on replay.
      if (!input.providerPrompts && index > 0) break;
      const message = memberMessage(input, material, member);
      const name = input.providerPrompts ? `${prefix}-member-${index + 1}` : prefix;
      if (!input.briefDir && message.length > messageLimit) {
        return yield* T3.stop(`Review member ${index + 1} exceeds ${messageLimit} characters. Reference checkout paths instead of pasting content into the brief or target.material.`);
      }
      messages.push(input.briefDir ? yield* deliver(name, input.briefDir, message) : message);
    }
    const answers = yield* Effect.all(
      input.members.map((member, index) =>
        agent.try(`${prefix}-member-${index + 1}`, {
          project: input.project,
          ...workspace,
          model: member,
          interactionMode: "plan",
          title: `council ${prefix}: ${labels[index]}`,
          brief: messages[index] ?? messages[0],
          returns: MemberReport,
          timeout: "1 hour",
        }),
      ),
      { concurrency: input.members.length },
    );

    const reports = answers.map((answer, index) => ({
      member: labels[index],
      report: answer.outcome === "done" ? (answer.value as Core.MemberReport) : null,
    }));
    const scores: Core.MemberScore[] = answers.map((answer, index) =>
      answer.outcome === "done"
        ? { member: labels[index], scores: (answer.value as Core.MemberReport).scores }
        : { member: labels[index], scores: null, failed: answer.reason },
    );
    const threads: Record<string, string> = {};
    answers.forEach((answer, index) => {
      if (answer.thread) threads[labels[index]] = answer.thread.threadId;
    });
    const findings = Core.numberFindings(reports).filter(f => input.threshold !== null || f.severity !== "nit");
    // agent.try exposes a reason string, not a failure code. Match the T3 deadline
    // exactly: cancellations, provider errors and mentions of timeouts are not retries.
    const deadline = "the agent's turn was stopped: it was not done after 1h";
    const failures = scores.filter(score => score.scores === null).map(score => score.failed);

    let dispositions: ReadonlyArray<Core.Disposition> | null = [];
    let conflict: string | null = null;
    let summary = reports.map(({ member, report }) => `${member}: ${report?.summary ?? "did not answer"}`).join("\n");
    let synthesisError: string | undefined;
    if (findings.length > 0) {
      const model = input.synthesizer ?? input.members[0];
      const compose = (material: string) =>
        Core.synthesisBrief({ target, material, brief: input.brief, reports, findings, prior: input.prior, batch: input.threshold === null },
          input.providerPrompts ? model.instanceId : undefined);
      let brief = compose(material);
      if (synthesisBudget && brief.length > synthesisBudget.limit) brief = compose(synthesisBudget.description);
      if (input.briefDir) brief = yield* deliver(`${prefix}-synthesis`, input.briefDir, brief);
      else if (brief.length > messageLimit) {
        synthesisError = `Review synthesis exceeds ${messageLimit} characters. Shorten the brief or reference checkout paths and retry.`;
      }
      const synthesis = synthesisError ? null : yield* agent.try(`${prefix}-synthesis`, {
        project: input.project,
        ...workspace,
        model,
        interactionMode: "plan",
        title: `council ${prefix}: synthesis`,
        brief,
        returns: input.threshold === null ? BatchSynthesis : Synthesis,
        timeout: "1 hour",
      });
      if (synthesis?.outcome === "done") {
        const value = synthesis.value as { dispositions: Core.Disposition[]; conflict: string | null; summary: string };
        dispositions = value.dispositions;
        conflict = value.conflict;
        summary = value.summary;
        threads.synthesis = synthesis.thread.threadId;
      } else {
        failures.push(synthesis?.reason);
        dispositions = null;
      }
    }

    const checked = yield* step(
      `${prefix}-check`,
      { returns: Checked },
      io(async () => ({ mutated: await changed() })),
    );

    const decision = Core.decide({
      scores,
      findings,
      dispositions,
      conflict,
      threshold: input.threshold,
      mutated: checked.mutated,
      synthesisError,
    });
    const timeout = decision.verdict === "incomplete" && !checked.mutated && failures.length > 0
      && failures.every(reason => reason === deadline);
    const result: RoundResult = {
      ...decision, scores, findings, summary, threads,
      ...(input.reportDeadline && timeout && dispositions === null ? { reason: `synthesis: ${deadline}` } : {}),
      ...(timeout ? { retryableTimeout: true as const } : {}),
    };
    return result;
  });
