// Council review: the pure parts (verdict, score table, briefs). No T3 globals, so it is testable
// with plain `node --test`. Adapted from tstack's council skill (MIT, see THIRD_PARTY.md) for two
// providers, with Pitako's review questions (completeness, correctness, scope), a simplicity question, and its
// per-finding dispositions as the synthesis.
import { investigation, skills } from "./skills.ts";

/** The questions every member answers, each scored out of 10. */
export const DIMENSIONS = ["completeness", "correctness", "scope", "simplicity"] as const;
export type Dimension = (typeof DIMENSIONS)[number];
// Reports journaled before simplicity existed lack it; a missing score neither lowers nor shows.
export type Scores = Readonly<Record<Exclude<Dimension, "simplicity">, number>> & { readonly simplicity?: number };
const given = (scores: Scores) => DIMENSIONS.flatMap((dimension) =>
  scores[dimension] === undefined ? [] : [[dimension, scores[dimension]] as const]);

export interface Finding {
  readonly dimension: Dimension;
  readonly severity: "blocker" | "major" | "minor" | "nit";
  readonly file?: string;
  readonly line?: number;
  readonly claim: string;
  readonly evidence: string;
  readonly fix?: string;
  readonly requirement?: string | null;
  readonly reproduction?: string | null;
}

export interface MemberReport {
  /** null only when the member could not review. */
  readonly scores: Scores | null;
  readonly summary: string;
  readonly findings: ReadonlyArray<Finding>;
}

export interface Disposition {
  readonly id: string;
  readonly decision: "include" | "discard" | "uncertain";
  readonly classification: "scoped-defect" | "related-improvement" | "out-of-scope" | "uncertain";
  readonly requirement: string | null;
  readonly reason: string;
  /** For a discarded finding: a real defect outside the target's scope, for later work. */
  readonly followUp?: string | null;
  readonly deferredMinor?: boolean;
}

export interface Target {
  readonly kind: "diff" | "plan" | "solution" | "codebase";
  readonly reference: string;
  readonly base?: string;
  readonly material?: string;
  readonly ignoredSince?: number;
}

export interface ModelChoice {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | number | boolean }>;
}

export const MIN_PROVIDERS = 2;

/** Why these members cannot form a council, or undefined when they can. */
export const membersProblem = (members: ReadonlyArray<ModelChoice>) => {
  const providers = new Set(members.map((member) => member.instanceId));
  return providers.size < MIN_PROVIDERS
    ? `council needs members from at least ${MIN_PROVIDERS} providers; got ${[...providers].join(", ") || "none"}`
    : undefined;
};

export const labelOf = (member: ModelChoice) => member.model;

export interface MemberScore {
  readonly member: string;
  readonly scores: Scores | null;
  readonly failed?: string;
}

/** The lowest of a member's scores, or null when it gave none. */
export const lowest = (scores: Scores | null) =>
  scores === null ? null : Math.min(...given(scores).map(([, score]) => score));

export interface NumberedFinding extends Finding {
  readonly id: string;
  readonly member: string;
}

export type Verdict = "admit" | "revise" | "contested" | "conflict" | "incomplete";

export interface Decision {
  readonly verdict: Verdict;
  readonly reason: string;
  readonly dispositions: ReadonlyArray<Disposition>;
}

/** Number every member's findings `m<member>-<n>`, in member order. */
export const numberFindings = (
  reports: ReadonlyArray<{ readonly member: string; readonly report: MemberReport | null }>,
): NumberedFinding[] =>
  reports.flatMap(({ member, report }, index) =>
    (report?.findings ?? []).map((finding, n) => ({ ...finding, id: `m${index + 1}-${n + 1}`, member })),
  );

export const optionalMinor = (f: Finding) => f.severity === "minor" && !f.requirement?.trim();

/** Only final reviews attest a reproduction or explicitly mark a minor as optional. */
export function finalDecisions(findings: readonly NumberedFinding[], providers: ReadonlyMap<string, string>) {
  const direct: Disposition[] = [];
  const pending: NumberedFinding[] = [];
  for (const f of findings) {
    if (optionalMinor(f)) {
      direct.push({ id: f.id, decision: "discard", classification: "related-improvement",
        requirement: null, reason: "No explicit requirement", followUp: f.claim + where(f) });
      continue;
    }
    const peers = findings.filter(g => !optionalMinor(g) && g.file === f.file && g.line === f.line);
    if ((f.severity === "major" || f.severity === "blocker") && f.file?.trim() && f.line && f.line > 0
      && f.claim.trim() && f.reproduction?.trim() && peers.every(g => g.reproduction === f.reproduction &&
        g.claim === f.claim && g.requirement === f.requirement && g.dimension === f.dimension && g.severity === f.severity && g.evidence.trim())
      && new Set(peers.map(g => providers.get(g.member)).filter(Boolean)).size >= MIN_PROVIDERS) {
      const first = peers[0];
      direct.push({ id: f.id, decision: first === f ? "include" : "discard", classification: "scoped-defect",
        requirement: f.requirement ?? null, reason: first === f ? "Independently reproduced: " + f.reproduction : "duplicate of " + first.id });
    } else pending.push(f);
  }
  return { direct, pending };
}

/**
 * Decide the round. Evidence decides through the dispositions; scores only gate admission.
 * - incomplete: fewer than two members answered, the synthesis is missing, or the checkout changed.
 * - conflict: the synthesis found that the brief cannot be met as written (a requirement collides
 *   with an exclusion or another requirement), so no fix of the target can satisfy it.
 * - revise: the synthesis included at least one finding.
 * - contested: nothing included, but a member scored a question below the threshold without a
 *   finding that held up.
 * - admit: nothing included and every member scored every question at least the threshold.
 */
export const decide = (input: {
  readonly scores: ReadonlyArray<MemberScore>;
  readonly findings: ReadonlyArray<NumberedFinding>;
  readonly dispositions: ReadonlyArray<Disposition> | null;
  /** The synthesis's `conflict`, when it ran. */
  readonly conflict?: string | null;
  /** null for Ralph batches: scores are diagnostic and minor fixes need an explicit requirement. */
  readonly threshold: number | null;
  /** A live round needs every score; measuring old journals keeps the three-score verdicts they had. */
  readonly requireSimplicity?: boolean;
  readonly mutated: boolean;
  readonly synthesisError?: string;
}): Decision => {
  // A member that gave no scores could not review: it does not count toward the minimum.
  const answered = input.scores.filter((score) => score.failed === undefined && score.scores !== null);
  const known = new Set(input.findings.map((finding) => finding.id));
  // Keep one disposition per known finding; a missing one is uncertain, never an include.
  const given = new Map((input.dispositions ?? []).filter((d) => known.has(d.id)).map((d) => [d.id, d]));
  const dispositions: Disposition[] = input.findings.map((finding) => {
    const found = given.get(finding.id);
    if (!found) {
      return { id: finding.id, decision: "uncertain", classification: "uncertain", requirement: null, reason: "no disposition" };
    }
    if (input.threshold === null && finding.severity === "minor" && found.decision === "include"
      && found.classification === "scoped-defect" && !found.requirement?.trim()) {
      return { ...found, decision: "discard", followUp: found.followUp?.trim() || finding.claim + where(finding) };
    }
    // Only an in-scope defect that is not a nit can be included.
    const includable = found.classification === "scoped-defect" && finding.severity !== "nit";
    return found.decision === "include" && !includable
      ? { ...found, decision: found.classification === "uncertain" ? "uncertain" : "discard" }
      : found;
  });

  if (input.mutated) {
    return { verdict: "incomplete", reason: "a reviewer changed the checkout during the review", dispositions };
  }
  if (answered.length < MIN_PROVIDERS) {
    const missing = input.scores.filter((score) => !answered.includes(score));
    return {
      verdict: "incomplete",
      reason: `only ${answered.length} member(s) reviewed: ${missing.map((score) => `${score.member}: ${score.failed ?? "no scores"}`).join("; ")}`,
      dispositions,
    };
  }
  if (input.findings.length > 0 && input.dispositions === null) {
    return { verdict: "incomplete", reason: input.synthesisError ?? "the synthesis did not finish", dispositions };
  }
  if (input.threshold === null && given.size !== known.size) {
    return { verdict: "incomplete", reason: "the synthesis omitted a finding", dispositions };
  }
  if (input.conflict) {
    return { verdict: "conflict", reason: `the brief cannot be met as written: ${input.conflict}`, dispositions };
  }
  const included = dispositions.filter((d) => d.decision === "include");
  if (included.length > 0) {
    return { verdict: "revise", reason: `${included.length} finding(s) to fix: ${included.map((d) => d.id).join(", ")}`, dispositions };
  }
  const threshold = input.threshold;
  if (threshold === null) return { verdict: "admit", reason: "no finding requires a repair", dispositions };
  const low = answered.filter((score) => {
    const min = lowest(score.scores);
    return min === null || min < threshold || (input.requireSimplicity === true && score.scores?.simplicity === undefined);
  });
  if (low.length > 0) {
    return {
      verdict: "contested",
      reason: `no finding was included, but ${low.map((score) => `${score.member} gave ${scoreText(score.scores)}`).join(", ")} (threshold ${input.threshold})`,
      dispositions,
    };
  }
  return { verdict: "admit", reason: `no finding to fix; every score is at least ${input.threshold}`, dispositions };
};

/** What a round decided, as much as the next round and a repair need. */
export interface RoundSummary {
  readonly verdict: Verdict;
  readonly findings: ReadonlyArray<NumberedFinding>;
  readonly dispositions: ReadonlyArray<Disposition>;
}

/** "completeness 10, correctness 9, scope 10, simplicity 8", or "no scores". */
export const scoreText = (scores: Scores | null) =>
  scores === null ? "no scores" : given(scores).map(([dimension, score]) => `${dimension} ${score}`).join(", ");

const where = (finding: Finding) =>
  finding.file ? ` (${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""})` : "";

export const withDecision = (round: RoundSummary, decision: Disposition["decision"]) =>
  round.findings.flatMap((finding) => {
    const disposition = round.dispositions.find((d) => d.id === finding.id);
    return disposition?.decision === decision ? [{ finding, disposition }] : [];
  });

/** Each finding the synthesis included, as text: what to fix, the evidence and why it counts. */
export const includedFindings = (round: RoundSummary) =>
  withDecision(round, "include").map(
    ({ finding, disposition }) =>
      `[${finding.id}] ${finding.dimension}, ${finding.severity}${where(finding)}: ${finding.claim}\n  Evidence: ${finding.evidence}` +
      `${finding.fix ? `\n  Suggested fix: ${finding.fix}` : ""}\n  Why it counts: ${disposition.reason}`,
  );

/** The real defects outside the target that the synthesis kept for later work. */
export const followUps = (round: RoundSummary) =>
  round.dispositions.flatMap((d) => (d.decision === "discard" && d.followUp?.trim() ? [d.followUp.trim()] : []));

/** The findings a repair must fix, for the worker. */
export const repairText = (round: RoundSummary) =>
  includedFindings(round)
    .map((text) => `- ${text}`)
    .join("\n");

/** Earlier rounds and the repair since, for the next round's members. */
export const priorText = (rounds: ReadonlyArray<RoundSummary>, changes: string, provisionalIncomplete = false) =>
  [
    ...rounds.map((round, index) => {
      if (provisionalIncomplete && round.verdict === "incomplete") {
        return [
          `Round ${index + 1}: incomplete. Provisional hints only. You may raise these again, including minor findings.`,
          ...round.findings.map((finding) => `- [${finding.id}] ${finding.severity}${where(finding)}: ${finding.claim} (${finding.evidence})`),
          ...followUps(round).map((text) => `- Possible follow-up: ${text}`),
        ].join("\n");
      }
      const lines = (decision: Disposition["decision"]) =>
        withDecision(round, decision).map(({ finding, disposition }) => `- [${finding.id}] ${finding.claim} (${disposition.reason})`);
      const admitted = lines("include");
      const discarded = lines("discard");
      return [
        `Round ${index + 1}: ${round.verdict}.`,
        admitted.length > 0 ? `Admitted, to be fixed:\n${admitted.join("\n")}` : "Nothing admitted.",
        discarded.length > 0 ? `Discarded:\n${discarded.join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }),
    changes.trim() ? `Changes since, as the author reports them:\n${changes.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

/** The council table for a PR description, one column per round. */
export const councilTable = (rounds: ReadonlyArray<ReadonlyArray<Pick<MemberScore, "member" | "scores">>>) => {
  const members = [...new Set(rounds.flatMap((round) => round.map((score) => score.member)))];
  const cell = (round: ReadonlyArray<Pick<MemberScore, "member" | "scores">>, member: string) => {
    const scores = round.find((entry) => entry.member === member)?.scores;
    return scores == null ? "no scores" : DIMENSIONS.map((dimension) => scores[dimension] ?? "–").join(" · ");
  };
  return [
    "## Council review",
    "",
    `Rounds: ${rounds.length}. Scores out of 10: completeness · correctness · scope · simplicity.`,
    "",
    `| Delegate | ${rounds.map((_, index) => `Round ${index + 1}`).join(" | ")} |`,
    `| --- | ${rounds.map(() => "---").join(" | ")} |`,
    ...members.map((member) => `| ${member} | ${rounds.map((round) => cell(round, member)).join(" | ")} |`),
  ].join("\n");
};

const section = (heading: string, body: string | undefined) =>
  body?.trim() ? `## ${heading}\n\n${body.trim()}\n\n` : "";

const targetSection = (target: Target, material: string) =>
  `${section(`Target: ${target.kind}`, `${target.reference}${target.base ? ` (against ${target.base})` : ""}`)}${section("Material", material)}`;

export type Prior = string | { readonly taskHistory: string };

const earlierRounds = (prior: Prior | undefined, instructions: string) => {
  if (!prior) return "";
  return section("Earlier rounds", typeof prior === "string" ? `${prior}\n\n${instructions}` : prior.taskHistory);
};

export const testValueReview = `For new and existing tests of changed behavior, ask what product bug each catches that others miss.
Flag checks of mocks alone, framework defaults, fixed values and duplicate cases when they protect
no distinct product contract. Show what can go and where any required behavior remains covered.`;

export const performanceReview = `Report material, avoidable performance costs introduced by this diff in normal use as major defects,
even without an explicit budget. Include test and gate runtime. Cite measurements or trace
excess work at realistic scale. Explain the saving. Skip speculative micro-optimizations.`;

export const staticPerformanceReview = `Report material, avoidable performance costs introduced by this diff in normal use as major defects,
even without an explicit budget, including obvious excess work in tests or gates. Cite existing
measurements or trace the excess work statically at realistic scale and explain the saving. Skip speculative micro-optimizations.`;

export type ExecutionPolicy = "static" | "targeted";

const memberExecutionRule = (execution?: ExecutionPolicy) => {
  if (execution === "static") {
    return `You are read-only and strictly static: do not edit files, commit, or delegate. Allow only file reads,
searches, and read-only git inspection. Do NOT run builds, tests, linters, benchmarks, package
managers, applications, or background tasks (e.g. manage_task). This rule overrides loaded skills
and GATES.md. If a suspected defect would need execution to confirm, report it with static evidence
and the single exact foreground command for synthesis to run.`;
  }
  if (execution === "targeted") {
    return `You are read-only and static by default: do not edit files, commit, or delegate. Allow file reads,
searches, and read-only git inspection. Do NOT rerun gates, test suites, builds, linters, benchmarks,
package managers, or background tasks (e.g. manage_task). This rule overrides loaded skills and GATES.md.
Only after static inspection identifies a specific suspected major or blocker (file, line, input, and
expected wrong result) that shared evidence cannot resolve, you may run at most one foreground
reproduction per case (at most three per review) using an existing binary or single isolated test with
no build; if it does not finish inline, stop and leave reproduction null.`;
  }
  return `You are read-only: do not edit files, commit, or delegate. Read anything in this checkout and run
commands that write nothing (tests are fine if they only write ignored build output).`;
};

export const memberBrief = (input: {
  readonly members: number;
  readonly target: Target;
  readonly material: string;
  readonly brief: string;
  readonly prior?: Prior;
  readonly execution?: ExecutionPolicy;
}, provider?: string) => `\
You are one of ${input.members} members of a review council. Each member uses a model from a
different provider and reviews the same target independently; you will not see the others' reports.

${memberExecutionRule(input.execution)}

${investigation("reviewer", provider)}\
Answer four questions about the target, against the brief. The brief's requirements define the scope.
- completeness: does the target do everything the brief requires? A requirement it misses or only
  half meets is a finding.
- correctness: does what it does work, without breaking an existing guarantee or introducing a
  failure? A concrete wrong behavior is a finding.
- scope: does it stay inside the brief? Work the brief did not ask for (an unrequested feature,
  refactor, rename, dependency or cleanup), work that belongs to another part of a larger plan, or
  anything the brief excludes is a finding; its fix is to remove it.
- simplicity: is it the simplest complete way to meet the brief? Code, abstraction, parsing,
  configurability, defensive handling or tests that no requirement needs, or that a smaller
  equivalent already covers, is a finding. Its fix names the simpler equivalent and where each
  required behavior stays covered. "major" when the simpler version keeps every required behavior
  and removes a notable amount of code, tests or gate time; otherwise a "nit" that does not lower
  the score.

How to review:
- Report only problems you can reach: a concrete input or path, ${input.execution ? "and a file and line." : "a file and line, a failing command."}
  No speculative guards.
- Report problems that matter, not every imperfection you can find. Each finding names its
  consequence: what goes wrong if the target ships as it is, and for whom (a user, a caller, the
  next piece of work, a reader who acts on a document). When you cannot name one, the finding is at
  most a "nit". A sentence that could be more precise, but that no one would act on wrongly, is a nit.
- The trigger must happen in normal use: something a person does following the documentation, or
  something agents commonly do (commit, create or switch branches, leave processes running, time
  out). Say in evidence how likely it is: common, plausible or rare. A trigger that needs the
  repository or environment set up on purpose (crafted ref or file names, unusual git or system
  settings, an agent sabotaging the work) is at most a "nit", unless the damage would be grave and
  unrecoverable, such as lost data.
- Do not deduct points for missing permanent tests on narrow fixes, UI polish, or exotic edges when
  the brief gives verification proof. Flag low-value or redundant new tests in the target.
- Do not ask for more than the brief requires. A problem in code the target did not touch, or an
  improvement the brief did not ask for, is at most a "nit" whose claim starts with "Out of scope:",
  and it does not lower a score.

${skills([
  ["ponytail-review", "the quality of the change: logic, safety, risky code without tests, lines not needed"],
  ["verify-behavior", "mode review-diff: whether the evidence shows the behavior the brief requires"],
  ["scope-discipline", "whether a demand traces to the brief before you raise it"],
], provider)}\
${input.target.kind === "diff" ? testValueReview + "\n" : ""}\
${input.target.kind === "diff" && provider === "antigravity"
  ? "Look especially for avoidable work and excessive data loading. Show a simpler equivalent.\n" : ""}\
${input.target.kind === "diff" ? (input.execution ? staticPerformanceReview : performanceReview) + "\n\n" : ""}\
Return { scores, summary, findings }:
- scores: { completeness, correctness, scope, simplicity }, each out of 10. 10 = nothing to fix on that
  question. Any score below 10 needs at least one finding of that dimension that explains it.
  null only if you could not review.
- findings: { dimension, severity, file?, line?, claim, evidence, fix? }. dimension is the question
  it answers. severity is the consequence, not how sure you are:
  - "blocker": wrong behavior, data loss or a security hole.
  - "major": a missed requirement, work outside the scope, or a defect that a user, a caller or the
    next piece of work will hit.
  - "minor": a real defect with a small consequence: a rare path, or a detail a reader could act on
    wrongly.
  - "nit": wording, style, or precision that changes no one's decision.
  The evidence says why the severity fits. An empty list is a valid answer.

${earlierRounds(input.prior, `Check that what was admitted is fixed, and review what the repair changed. Do not raise again what was discarded unless you have new evidence. Earlier rounds already reviewed what the repair did not touch: a new finding there is at most a "nit", unless it is a blocker or a major.`)}\
${section("Brief", input.brief)}\
${targetSection(input.target, input.material)}`;

export const synthesisBrief = (input: {
  readonly arbitration?: boolean;
  readonly batch?: boolean;
  readonly staticMembers?: boolean;
  readonly target: Target;
  readonly material: string;
  readonly brief: string;
  readonly reports: ReadonlyArray<{ readonly member: string; readonly report: MemberReport | null }>;
  readonly findings: ReadonlyArray<NumberedFinding>;
  readonly prior?: Prior;
}, provider?: string) => `\
You are the synthesizer of a review council. ${input.reports.length} members from different providers
reviewed the same target independently. You are read-only: do not edit files, commit, or delegate.

${investigation("synthesis", provider)}\
${input.arbitration ? "Arbitrate only the listed findings. Inspect the referenced Git range and relevant paths as needed. Spec gaps are handled separately.\n" : ""}\
${input.staticMembers ? `Members reviewed statically and could not execute commands. Prefer static verification; only when static
inspection cannot resolve a suspected major or blocker, you may run the single specific foreground command
the member proposed (never suites, builds, linters, or background tasks such as manage_task).\n` : ""}\
Check every finding against the code in this checkout yourself. Evidence decides, not how many
members raised it: two members agreeing is not proof, and a split is not a tie to break by preference.

Return { dispositions, conflict, summary }:
- dispositions: exactly one per finding id below:
  { id, decision: "include" | "discard" | "uncertain",
    classification: "scoped-defect" | "related-improvement" | "out-of-scope" | "uncertain",
    requirement, reason, followUp${input.batch ? ", deferredMinor" : ""} }
  - scoped-defect: the target misses a requirement of the brief, breaks a requirement or an existing
    guarantee, does work outside the brief's scope, or adds complexity a simpler equivalent avoids
    while keeping every required behavior (simplicity). Cite the requirement, scope or exclusion in
    requirement (null otherwise). Only a scoped-defect can be "include", and never a nit.
${input.target.kind === "diff" ? `  - Include a confirmed material, avoidable performance cost introduced by the diff in normal
    use as a scoped-defect, even without a budget. ${input.staticMembers ? "Verify existing measurements" : "Verify measurements"} or trace the excess work
    at realistic scale, including tests and gates. Discard speculative micro-optimizations.
` : ""}\
  - Include a confirmed simplicity finding only after checking that the simpler version keeps every
    required behavior and that each distinct product failure stays caught.
  - related-improvement / out-of-scope: a suggestion beyond what the brief asks. Never include.
  - A claim you could not confirm or refute is uncertain, never include.
  - Weigh the consequence the member names, not only whether the claim is true. A true claim whose
    only consequence is a less precise sentence that no one would act on wrongly is a nit: discard it.
  - A defect whose trigger needs a contrived setup (the repository or environment prepared on
    purpose, not normal use by a person or an agent) is discarded, unless the damage would be grave
    and unrecoverable, such as lost data.
  - Duplicates: include or keep one, discard the rest with reason "duplicate of <id>".
  - followUp: ${input.batch ? `discard confirmed minors without an explicit requirement and keep them as follow-ups.
    Set deferredMinor true only for a confirmed scoped defect you discard as minor despite an explicit
    requirement. Give the requirement, reason for the low impact and actionable followUp. Otherwise
    set it false. Include confirmed majors and blockers. Reopen prior minors only with new evidence
    or increased impact since the recorded decision. Cite the change. Also keep real defects outside
    this target's scope as follow-ups. Otherwise use null. Give one or two` : `null, unless you discard a finding that the evidence confirms as a real defect outside
    this target's scope (it is already on the base, or it belongs to other work). Then one or two`}
    sentences that later work can act on: what is wrong, where, and the consequence. A defect the
    brief already records for later gets no followUp.
- conflict: null, unless the brief cannot be met as written: meeting one of its requirements would
  break an exclusion or another requirement, so no fix of the target can satisfy both. Then say
  which ones collide. A defect the author can fix is never a conflict.
- summary: the useful findings, the disagreements between members, and the next steps.

${skills([
  ["verify-behavior", "mode review-diff: whether a finding's evidence holds"],
  ["scope-discipline", "whether a finding's demand traces to the brief"],
], provider)}\
${earlierRounds(input.prior, `Keep the decision an earlier round made on the same claim: what it discarded stays discarded, unless a member brings evidence that round did not have or the changes since made the claim true; say which in reason. What it admitted and the changes fixed is no longer a finding.`)}\
${section("Findings", JSON.stringify(input.findings, null, 2))}\
${input.arbitration ? "" : section(
  "Member summaries",
  input.reports
    .map(({ member, report }) => `- ${member}: ${report ? `${scoreText(report.scores)}. ${report.summary}` : "did not answer"}`)
    .join("\n"),
)}\
${section("Brief", input.brief)}\
${targetSection(input.target, input.material)}`;
