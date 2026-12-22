// One council round as workflow primitives: members in parallel, then a synthesis.
// Call it from a workflow body with a unique `prefix` per round; it names its steps after it.
import { Compliance } from "./schemas.ts";
import * as Core from "./council-core.ts";
import { deliver, messageLimit, verifyAgent } from "./delivery.ts";
import { runCommand } from "./exec.ts";
import { fingerprint, ignoredChanges } from "./git.ts";
import { io } from "./io.ts";

const { agent, step } = T3;

const findingFields = {
  dimension: Schema.Literals(["completeness", "correctness", "scope", "simplicity"]),
  severity: Schema.Literals(["blocker", "major", "minor", "nit"]),
  file: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
  claim: Schema.String,
  evidence: Schema.String,
  fix: Schema.optional(Schema.String),
};

export const Scores = Schema.Struct({
  completeness: Schema.Number,
  correctness: Schema.Number,
  scope: Schema.Number,
  // Optional only so reports journaled before simplicity existed still decode on replay.
  simplicity: Schema.optional(Schema.Number),
});

const memberFields = {
  scores: Schema.NullOr(Scores),
  summary: Schema.String,
  findings: Schema.Array(Schema.Struct(findingFields)),
};
export const MemberReport = Schema.Struct(memberFields);
const finalFields = { ...memberFields, findings: Schema.Array(Schema.Struct({
  ...findingFields, requirement: Schema.NullOr(Schema.String), reproduction: Schema.NullOr(Schema.String),
})) };
const FinalMember = Schema.Struct(finalFields);
const FinalReviewer = Schema.Struct({ ...finalFields, compliance: Compliance });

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
const diffMaterial = async (checkout: string, base: string, ignoredSince?: number) => {
  const diff = await git(checkout, ["diff", "--no-color", base]);
  const untracked = (await git(checkout, ["ls-files", "--others", "--exclude-standard"])).trim();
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
  step?: typeof T3.step;
  readonly audit?: { index: number; brief: string };
  readonly providerPrompts?: boolean;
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
  /** Optional execution restriction for Ralph councils; omitted by standalone review. */
  readonly execution?: Core.ExecutionPolicy;
  /** Shared evidence appended only to member briefs (not synthesis). */
  readonly memberExtra?: string;
}

export interface RoundResult {
  readonly confirmed?: string[];
  readonly compliance?: typeof Compliance.Type;
  readonly auditError?: string;
  readonly verdict: Core.Verdict;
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

const memberMessage = (input: RoundInput, material: string, member: Core.ModelChoice) =>
  Core.memberBrief({ ...input, members: input.members.length, material }, input.providerPrompts ? member.instanceId : undefined);

export const consult = (
  prefix: string, input: RoundInput, material: string, changed: () => Promise<boolean>,
) =>
  Effect.gen(function* () {
    const workspace =
      input.checkout === input.project ? {} : { workspace: { type: "existing_worktree" as const, worktreePath: input.checkout } };
    const target = input.target;
    const labels = input.members.map(Core.labelOf);
    const messages: string[] = [];
    for (const [index, member] of input.members.entries()) {
      // Generic rounds share a single delivery step, including on replay.
      if (!input.providerPrompts && !input.audit && index > 0) break;
      let message = memberMessage(input, material, member);
      if (input.memberExtra) message += `\n\n${input.memberExtra.trim()}`;
      if (input.audit) message += `
Within the review range, check for logic or tests duplicated across batches or interfaces.
Suggest a shared implementation or the smallest set of tests that catches each distinct product failure.
Report duplication whose removal keeps every distinct product failure caught as a simplicity finding.
For each finding set requirement to the exact violated requirement or null if none.
Set reproduction only for an in-scope major or blocker you independently reproduced at the cited
file and line. Give the exact command or input and observed failure, without variable timing or paths.
Shared acceptance evidence and predicted failures never qualify as a reproduction.
Use null for unverified, disputed or previously discarded issues. Do not run extra builds to fill it.`;
      if (index === input.audit?.index) {
        message += `\n\nAdditional mandatory assignment. Return the following report in the compliance field
alongside scores, summary and findings. Record spec gaps in compliance even if outside the review delta.
${input.audit.brief}`;
      }
      const name = input.providerPrompts || input.audit ? `${prefix}-member-${index + 1}` : prefix;
      if (!input.briefDir && message.length > messageLimit) {
        return yield* T3.stop(`Review member ${index + 1} exceeds ${messageLimit} characters. Reference checkout paths instead of pasting content into the brief or target.material.`);
      }
      messages.push(input.briefDir ? yield* deliver(name, input.briefDir, message, input.step) : message);
    }
    const ask = input.threshold === null ? verifyAgent : agent.try;
    const answers = yield* Effect.all(
      input.members.map((member, index) =>
        ask(`${prefix}-member-${index + 1}`, {
          project: input.project,
          ...workspace,
          model: member,
          interactionMode: "plan",
          title: `council ${prefix}: ${labels[index]}`,
          brief: messages[index] ?? messages[0],
          returns: input.audit?.index === index ? FinalReviewer : input.audit ? FinalMember : MemberReport,
          timeout: "1 hour",
        }),
      ),
      { concurrency: input.members.length },
    );

    const auditor = input.audit && answers[input.audit.index];
    const compliance = auditor?.outcome === "done" ? (auditor.value as typeof FinalReviewer.Type).compliance : undefined;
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

    const { direct, pending } = input.audit
      ? Core.finalDecisions(findings, new Map(input.members.flatMap((m, i) =>
          scores[i].scores ? [[labels[i], m.instanceId] as const] : [])))
      : { direct: [], pending: findings };
    let dispositions: ReadonlyArray<Core.Disposition> | null = direct;
    let conflict: string | null = null;
    let summary = reports.map(({ member, report }) => `${member}: ${report?.summary ?? "did not answer"}`).join("\n");
    let synthesisError: string | undefined;
    if (pending.length > 0 && (input.threshold !== null || scores.filter(s => s.scores).length >= Core.MIN_PROVIDERS)) {
      const model = input.synthesizer ?? input.members[0];
      const arbitration = !!input.audit;
      let brief = Core.synthesisBrief({
        target, arbitration, material: arbitration ? "" : material, brief: input.brief,
        reports, findings: pending, prior: input.prior, batch: input.threshold === null,
        staticMembers: input.execution === "static",
      }, input.providerPrompts ? model.instanceId : undefined);
      if (input.briefDir) brief = yield* deliver(`${prefix}-synthesis`, input.briefDir, brief, input.step);
      else if (brief.length > messageLimit) {
        synthesisError = `Review synthesis exceeds ${messageLimit} characters. Shorten the brief or reference checkout paths and retry.`;
      }
      const synthesis = synthesisError ? null : yield* ask(`${prefix}-synthesis`, {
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
        dispositions = [...direct, ...value.dispositions.filter(d => pending.some(f => f.id === d.id))];
        conflict = value.conflict;
        summary = value.summary;
        threads.synthesis = synthesis.thread.threadId;
      } else {
        if (synthesis && input.threshold === null) synthesisError = "synthesis: " + synthesis.reason;
        dispositions = null;
      }
    }

    const checked = yield* (input.step ?? step)(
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
      requireSimplicity: true,
      mutated: checked.mutated,
      synthesisError,
    });
    const result: RoundResult = {
      ...decision, scores, findings, summary, threads,
      ...(decision.verdict === "incomplete" && !checked.mutated && direct.length
        ? { confirmed: Core.includedFindings({ findings, dispositions: direct, verdict: decision.verdict }) } : {}),
      ...(compliance ? { compliance } : {}),
      ...(auditor?.outcome === "failed" ? { auditError: auditor.reason } : {}),
    };
    return result;
  });
