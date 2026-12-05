// Council review: the pure parts (verdict, score table, briefs). No T3 globals, so it is testable
// with plain `node --test`. Adapted from tstack's council skill (MIT, see THIRD_PARTY.md) for two
// providers, with Pitako's per-finding dispositions as the synthesis.

export interface Finding {
  readonly severity: "blocker" | "major" | "minor" | "nit";
  readonly file?: string;
  readonly line?: number;
  readonly claim: string;
  readonly evidence: string;
  readonly fix?: string;
}

export interface MemberReport {
  readonly score: number | null;
  readonly summary: string;
  readonly findings: ReadonlyArray<Finding>;
}

export interface Disposition {
  readonly id: string;
  readonly decision: "include" | "discard" | "uncertain";
  readonly classification: "scoped-defect" | "related-improvement" | "out-of-scope" | "uncertain";
  readonly requirement: string | null;
  readonly reason: string;
}

export interface Target {
  readonly kind: "diff" | "plan" | "solution" | "codebase";
  readonly reference: string;
  readonly base?: string;
  readonly material?: string;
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
  readonly score: number | null;
  readonly failed?: string;
}

export interface NumberedFinding extends Finding {
  readonly id: string;
  readonly member: string;
}

export type Verdict = "admit" | "revise" | "contested" | "incomplete";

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

/**
 * Decide the round. Evidence decides through the dispositions; scores only gate admission.
 * - incomplete: fewer than two members answered, the synthesis is missing, or the checkout changed.
 * - revise: the synthesis included at least one finding.
 * - contested: nothing included, but a member scored below the threshold (or gave no score).
 * - admit: nothing included and every member scored at least the threshold.
 */
export const decide = (input: {
  readonly scores: ReadonlyArray<MemberScore>;
  readonly findings: ReadonlyArray<NumberedFinding>;
  readonly dispositions: ReadonlyArray<Disposition> | null;
  readonly threshold: number;
  readonly mutated: boolean;
}): Decision => {
  const answered = input.scores.filter((score) => score.failed === undefined);
  const known = new Set(input.findings.map((finding) => finding.id));
  // Keep one disposition per known finding; a missing one is uncertain, never an include.
  const given = new Map((input.dispositions ?? []).filter((d) => known.has(d.id)).map((d) => [d.id, d]));
  const dispositions: Disposition[] = input.findings.map((finding) => {
    const found = given.get(finding.id);
    if (!found) {
      return { id: finding.id, decision: "uncertain", classification: "uncertain", requirement: null, reason: "no disposition" };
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
    const failed = input.scores.filter((score) => score.failed !== undefined);
    return {
      verdict: "incomplete",
      reason: `only ${answered.length} member(s) answered: ${failed.map((score) => `${score.member}: ${score.failed}`).join("; ")}`,
      dispositions,
    };
  }
  if (input.findings.length > 0 && input.dispositions === null) {
    return { verdict: "incomplete", reason: "the synthesis did not finish", dispositions };
  }
  const included = dispositions.filter((d) => d.decision === "include");
  if (included.length > 0) {
    return { verdict: "revise", reason: `${included.length} finding(s) to fix: ${included.map((d) => d.id).join(", ")}`, dispositions };
  }
  const low = answered.filter((score) => score.score === null || score.score < input.threshold);
  if (low.length > 0) {
    return {
      verdict: "contested",
      reason: `no finding was included, but ${low.map((score) => `${score.member} gave ${score.score ?? "no score"}`).join(", ")} (threshold ${input.threshold})`,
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

const where = (finding: Finding) =>
  finding.file ? ` (${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""})` : "";

const withDecision = (round: RoundSummary, decision: Disposition["decision"]) =>
  round.findings.flatMap((finding) => {
    const disposition = round.dispositions.find((d) => d.id === finding.id);
    return disposition?.decision === decision ? [{ finding, disposition }] : [];
  });

/** The findings a repair must fix, for the worker. */
export const repairText = (round: RoundSummary) =>
  withDecision(round, "include")
    .map(
      ({ finding, disposition }) =>
        `- [${finding.id}] ${finding.severity}${where(finding)}: ${finding.claim}\n  Evidence: ${finding.evidence}` +
        `${finding.fix ? `\n  Suggested fix: ${finding.fix}` : ""}\n  Why it counts: ${disposition.reason}`,
    )
    .join("\n");

/** Earlier rounds and the repair since, for the next round's members. */
export const priorText = (rounds: ReadonlyArray<RoundSummary>, changes: string) =>
  [
    ...rounds.map((round, index) => {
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
export const councilTable = (rounds: ReadonlyArray<ReadonlyArray<MemberScore>>) => {
  const members = [...new Set(rounds.flatMap((round) => round.map((score) => score.member)))];
  const cell = (round: ReadonlyArray<MemberScore>, member: string) => {
    const score = round.find((entry) => entry.member === member);
    return score?.score == null ? "no score" : `${score.score}/10`;
  };
  return [
    "## Council review",
    "",
    `Rounds: ${rounds.length}`,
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

export const memberBrief = (input: {
  readonly members: number;
  readonly target: Target;
  readonly material: string;
  readonly brief: string;
  readonly prior?: string;
}) => `\
You are one of ${input.members} members of a review council. Each member uses a model from a
different provider and reviews the same target independently; you will not see the others' reports.

You are read-only: do not edit files, commit, or delegate. Read anything in this checkout and run
commands that write nothing (tests are fine if they only write ignored build output).

How to review:
- Review the target against the brief. The brief's requirements define the scope.
- Report only problems you can reach: a concrete input or path, a file and line, a failing command.
  No speculative guards.
- Do not deduct points for missing permanent tests on narrow fixes, UI polish, or exotic edges when
  the brief gives verification proof. Flag low-value or redundant new tests in the diff.
- Something outside the brief's scope is at most a "nit" whose claim starts with "Out of scope:".
- Do not push for more scope, extra helpers, or tests just to raise the score.

Return { score, summary, findings }:
- score: out of 10. 10 = ship as is; 8-9 = only minor issues or nits; below 8 = something must be
  fixed first. null only if you could not review.
- findings: { severity, file?, line?, claim, evidence, fix? }. severity is "blocker" (wrong behavior,
  data loss or a security hole in scope), "major" (a real defect in scope), "minor" or "nit".
  An empty list is a valid answer.

${section("Earlier rounds", input.prior ? `${input.prior}\n\nCheck that what was admitted is fixed. Do not raise again what was discarded unless you have new evidence.` : undefined)}\
${section("Brief", input.brief)}\
${targetSection(input.target, input.material)}`;

export const synthesisBrief = (input: {
  readonly target: Target;
  readonly material: string;
  readonly brief: string;
  readonly reports: ReadonlyArray<{ readonly member: string; readonly report: MemberReport | null }>;
  readonly findings: ReadonlyArray<NumberedFinding>;
}) => `\
You are the synthesizer of a review council. ${input.reports.length} members from different providers
reviewed the same target independently. You are read-only: do not edit files, commit, or delegate.

Check every finding against the code in this checkout yourself. Evidence decides, not how many
members raised it: two members agreeing is not proof, and a split is not a tie to break by preference.

Return { dispositions, summary }:
- dispositions: exactly one per finding id below:
  { id, decision: "include" | "discard" | "uncertain",
    classification: "scoped-defect" | "related-improvement" | "out-of-scope" | "uncertain",
    requirement, reason }
  - scoped-defect: it breaks a requirement of the brief or an existing guarantee. Cite which in
    requirement (null otherwise). Only a scoped-defect can be "include", and never a nit.
  - A claim you could not confirm or refute is uncertain, never include.
  - Duplicates: include or keep one, discard the rest with reason "duplicate of <id>".
- summary: the useful findings, the disagreements between members, and the next steps.

${section("Findings", JSON.stringify(input.findings, null, 2))}\
${section(
  "Member summaries",
  input.reports
    .map(({ member, report }) => `- ${member}: ${report ? `${report.score ?? "no score"}/10. ${report.summary}` : "did not answer"}`)
    .join("\n"),
)}\
${section("Brief", input.brief)}\
${targetSection(input.target, input.material)}`;
