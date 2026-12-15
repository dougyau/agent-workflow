// The architecture consultation without the T3 globals: its data, briefs and memo.
// Two authors from different providers each write a plan for the same decision, attack each
// other's plan, a strict judge verifies the attacks and writes one plan, and the authors attack
// that plan until the judge accepts nothing serious. The workflow is workflow/architecture.ts.

export interface Question {
  readonly id: string;
  readonly question: string;
  /** The answer the asker recommends; "accept" picks it. */
  readonly recommendation: string;
  readonly reason: string;
}

export interface AuthorResult {
  readonly summary: string;
  readonly questions: ReadonlyArray<Question>;
}

export const KINDS = ["flaw", "missing", "scope", "unsupported"] as const;
export const SEVERITIES = ["blocker", "major", "minor"] as const;

export interface Attack {
  readonly kind: (typeof KINDS)[number];
  readonly severity: (typeof SEVERITIES)[number];
  readonly claim: string;
  readonly evidence: string;
  readonly fix?: string;
}

export interface AttackReport {
  readonly findings: ReadonlyArray<Attack>;
  readonly summary: string;
}

export interface NumberedAttack extends Attack {
  readonly id: string;
  /** Who attacked, and which plan. */
  readonly by: string;
  readonly target: string;
}

export interface Disposition {
  readonly id: string;
  readonly decision: "accept" | "reject" | "uncertain";
  readonly reason: string;
}

export interface Judgment {
  readonly dispositions: ReadonlyArray<Disposition>;
  readonly summary: string;
  readonly questions: ReadonlyArray<Question>;
  readonly disagreements: ReadonlyArray<string>;
}

export interface Answer {
  readonly id: string;
  readonly question: string;
  readonly outcome: "accepted" | "answered" | "deferred";
  readonly answer: string;
}

export interface Context {
  readonly id: string;
  readonly decisionPath: string;
  readonly decisionText: string;
  /** The memo of an earlier consultation this one continues, if any. */
  readonly previous?: { readonly path: string; readonly text: string };
  /** The checkout has a CodeGraph index (.codegraph/). */
  readonly codegraph: boolean;
}

const section = (heading: string, body: string | undefined) =>
  body && body.trim() ? `## ${heading}\n\n${body.trim()}\n\n` : "";

const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

/** File names: a model id as a safe slug. */
export const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "x";

/** Ids the judge can answer: x1-1 (cross attack by author 1), f2-1-3 (final round 2, author 1, third). */
export const numberAttacks = (prefix: string, by: string, target: string, report: AttackReport | null) =>
  (report?.findings ?? []).map((attack, index): NumberedAttack => ({ ...attack, id: `${prefix}-${index + 1}`, by, target }));

/** The judge's dispositions, one per attack; an attack it left out counts as uncertain. */
export const settle = (attacks: ReadonlyArray<NumberedAttack>, dispositions: ReadonlyArray<Disposition>) =>
  attacks.map((attack) => {
    const found = dispositions.find((item) => item.id === attack.id);
    return {
      ...attack,
      decision: found?.decision ?? ("uncertain" as const),
      reason: found?.reason ?? "the judge gave no disposition",
    };
  });

export type Settled = ReturnType<typeof settle>[number];

/** Accepted attacks that change the plan materially: another attack round is worth it. */
export const serious = (settled: ReadonlyArray<Settled>) =>
  settled.filter((item) => item.decision === "accept" && item.severity !== "minor");

const rules = (context: Context, write: string | null) => `\
This is design advice for a decision, not implementation.
- Do not change the code: no edits, commits, branch changes, installs or settings. ${
  write ? `The only file you may write is ${write}.` : "Write no files."
} You may run commands that write nothing git tracks (builds and tests into ignored output are fine).
- The baseline is the smallest alternative that resolves the decision's problem. A requirement beyond
  it is an option for the human, with its cost, never an obligation.
- One plan. Do not split the work into a plan and a follow-up, "-extra" or later-phase plan. Each
  option beyond the baseline is a question for the human now; what is not in this plan is listed as
  not in it, without proposing another plan for it.
- Human decisions in the decision file are settled. Do not reopen them.
- Back every claim that matters with evidence: a file and line, a command and its output, or a quote
  from the decision. Keep facts, assumptions and preferences apart.
- Something only a person can settle (a preference, a scope choice, the result of running something
  you may not run) is a question for the human, with your recommended answer.${
  context.codegraph
    ? `
- This checkout has a CodeGraph index (.codegraph/). Use it first to find code, its callers and which
  module owns it: the codegraph_explore tool, or \`codegraph explore "<symbols or question>"\` in a
  shell. Use grep for literal text only.`
    : ""
}`;

const decisionSection = (context: Context) =>
  section(`Decision (${context.decisionPath})`, context.decisionText) +
  section(
    `Earlier consultation (${context.previous?.path ?? ""})`,
    context.previous
      ? `Context only: the decision above is what counts now.\n\n${context.previous.text}`
      : undefined,
  );

const QUESTIONS = `\
- questions: { id, question, recommendation, reason } for what only the human can settle; id is short
  (letters, digits, "-"). An empty list is fine.`;

export const PLAN_SECTIONS = `\
1. Problem and baseline: the problem in one paragraph, and the smallest alternative that resolves it.
2. Recommendation: the design you recommend, and why.
3. Design: what changes, module by module or file by file, with the contracts between them.
4. Alternatives: the others you considered and why you rejected each.
5. Options beyond the baseline: each with its cost, and the question that decides it. None is fine.
   An option the human declines moves to "Not in this plan"; it is never a second plan.
6. Risks and verification: what could go wrong and how to check the design works.
7. Evidence: the facts the design rests on, with file and line.
8. Open questions: what only the human can settle.`;

export const authorBrief = (context: Context, path: string) => `\
You are one of two architects. Each of you, from a different provider, writes a plan for the same
decision without seeing the other's. Afterwards each of you attacks the other's plan, and a judge
verifies the attacks and writes the final plan.

${rules(context, path)}

Read the decision and the code it touches. Then write your complete plan to ${path}, in Markdown,
with these sections:
${PLAN_SECTIONS}

Return { summary, questions }:
- summary: your recommendation in two or three sentences.
${QUESTIONS}

${decisionSection(context)}`;

export const ATTACK_RULES = `\
Find what is wrong with the plan, not what you would have done differently:
- flaw: it would not work against the actual code, or it breaks an existing guarantee. Cite where.
- missing: an obligation or question of the decision that it does not resolve.
- scope: work beyond the baseline that it does not present as an option with its cost, or a split
  into a follow-up, "-extra" or later-phase plan.
- unsupported: a claim the design depends on that has no evidence, or that the code contradicts.
A different design is a finding only when the plan's choice fails the decision or the baseline.
severity: "blocker" (the plan cannot work or violates the decision), "major" (a real defect or a
missed obligation), "minor" (worth fixing, does not change the design).

Return { findings, summary }: findings are { kind, severity, claim, evidence, fix? }; evidence is a
file and line, a command and its output, or a quote. An empty list is a valid answer.`;

export const crossAttackBrief = (other: string, path: string) => `\
Now attack the other architect's plan, in ${path} (${other}). You stay read-only: write no files.

${ATTACK_RULES}`;

export const finalAttackBrief = (path: string, round: number, earlier: ReadonlyArray<Settled>) => `\
The judge wrote the final plan, in ${path}. Attack it (round ${round}). You stay read-only: write no
files. It may differ from both plans; judge it on its own against the decision and the code.

${ATTACK_RULES}
${section(
  "Earlier attacks and the judge's dispositions",
  earlier.length > 0
    ? `Do not raise a rejected attack again unless you have new evidence. Check that accepted ones are fixed.\n\n${fenced(
        earlier.map(({ id, kind, severity, claim, decision, reason }) => ({ id, kind, severity, claim, decision, reason })),
      )}`
    : undefined,
)}`;

const JUDGMENT = `\
Return { dispositions, summary, questions, disagreements }:
- dispositions: exactly one per attack id: { id, decision: "accept" | "reject" | "uncertain", reason }.
  Accept only what you confirmed yourself in the code or the decision. Evidence decides, not who
  raised it or how many did. A claim you could neither confirm nor refute is uncertain.
- summary: what you decided and why, in a few sentences.
${QUESTIONS} Ask only what changes the plan; merge what the authors asked.
- disagreements: points where the evidence does not settle the choice, each with both sides.`;

export const judgeBrief = (
  context: Context,
  path: string,
  plans: ReadonlyArray<{ readonly label: string; readonly path: string; readonly summary: string; readonly questions: ReadonlyArray<Question> }>,
  attacks: ReadonlyArray<NumberedAttack>,
) => `\
You are the judge of an architecture consultation. Be strict. Two architects from different providers
each wrote a plan for the decision below, then attacked each other's plan.

${rules(context, path)}

1. Read the decision and both plans:
${plans.map((plan) => `   - ${plan.label}: ${plan.path}`).join("\n")}
2. Verify every attack against the code and the decision yourself.
3. Write the final plan to ${path}, in Markdown, with the same sections as the authors' plans:
${PLAN_SECTIONS}
   Then add two sections: "Origin" (which parts come from which plan, and what you changed) and
   "Rejected" (the attacks and alternatives you rejected, each with its reason). Choose one plan or
   combine them; either way the result must be the baseline unless the decision asks for more.
4. End the recommendation with a suggested implementation route and one reason specific
   to this design. Prefer direct \`execute\` for bounded work in one session, or \`plan\` then
   Ralph for long dependency chains or unattended work needing durable progress.
   This is advice only. Keep it current when revising the plan. Leave the choice to the human.

${JUDGMENT}

${section("Authors' summaries and questions", fenced(plans.map(({ label, summary, questions }) => ({ label, summary, questions }))))}\
${section("Attacks", fenced(attacks))}\
${decisionSection(context)}`;

export const answersBrief = (path: string, answers: ReadonlyArray<Answer>) => `\
The human answered your questions. "accepted" took your recommendation; "deferred" leaves the point
open: keep the plan safe without it and say so in the plan. Update ${path} to follow the answers,
then return the same shape as before, with dispositions empty and only questions that are still open
and new.

${fenced(answers)}`;

export const finalJudgeBrief = (path: string, round: number, attacks: ReadonlyArray<NumberedAttack>) => `\
Round ${round}: both architects attacked your plan in ${path}. Verify every attack as before. Fix the
plan in ${path} for each one you accept, and add the rejected ones to its "Rejected" section.

${JUDGMENT}

${section("Attacks", fenced(attacks))}`;

// -- the thread that started the run ----------------------------------------------------------------

/** What the starting thread returns for a batch of questions. */
export interface ThreadReply {
  readonly answers: ReadonlyArray<{ readonly id: string; readonly outcome: Answer["outcome"]; readonly answer: string }>;
}

/** The human's answers in the order asked; a question the reply leaves out stays open. */
export const repliedAnswers = (questions: ReadonlyArray<Question>, reply: ThreadReply): Answer[] =>
  questions.map((question) => {
    const given = reply.answers.find((answer) => answer.id === question.id);
    if (given === undefined) return { id: question.id, question: question.question, outcome: "deferred", answer: "not answered" };
    const answer = given.outcome === "accepted" && given.answer.trim() === "" ? question.recommendation : given.answer;
    return { id: question.id, question: question.question, outcome: given.outcome, answer };
  });

export const threadQuestionsBrief = (id: string, planPath: string, questions: ReadonlyArray<Question>) => `\
The architecture consultation "${id}" you started needs the human to decide ${questions.length === 1 ? "one question" : `${questions.length} questions`}.
The judge's current plan is ${planPath}; read it only if a question needs context.

Ask the human now, in this chat and in the language they use here. Number the questions, and give
each one its recommendation and reason. They may take the recommendation, answer differently, or
leave a question open. Do not decide for them, and do not change any file.

Then end your turn WITHOUT calling t3_submit_output: the consultation waits for the human, as long
as it takes. When they answer, call t3_submit_output once, with every question:
- "accepted" when they take the recommendation (answer: the recommendation),
- "answered" when they decide otherwise (answer: their decision, in their words),
- "deferred" when they leave it open or skip it (answer: why, if they said).
If they answer only some, ask once about the rest; what they still skip is "deferred".

${fenced(questions)}`;

export interface Report {
  readonly outcome: "complete" | "unresolved";
  readonly memo: string;
  readonly plan: string;
  readonly summary: string;
  readonly openQuestions: ReadonlyArray<string>;
  readonly disagreements: ReadonlyArray<string>;
}

export const reportBrief = (id: string, report: Report) => `\
The architecture consultation "${id}" you started has ${report.outcome === "complete" ? "finished" : "finished unresolved: the judge still accepted serious attacks, an agent did not answer, or the judge did not take in the answers"}.
The memo is ${report.memo}: the final plan first, then how it was reached.

If this consultation was one step of your task (for example, writing a spec from it), read the memo
and go on with that task now. Otherwise, read the memo and give the human its recommendation, the
open questions and the disagreements, briefly, in the language they use here.
Include the suggested route (direct execute or plan then Ralph) and why. If missing, suggest
one based on whether the work needs durable progress across sessions. Never start either
route merely because it was recommended.

${fenced(report)}`;

export const retryFileBrief = (path: string) => `\
The file ${path} is missing or empty. Write your complete plan there, then return the same shape as before.`;

export interface Memo {
  readonly id: string;
  readonly status: "complete" | "unresolved";
  readonly decisionPath: string;
  readonly plan: string;
  readonly authors: ReadonlyArray<{ readonly label: string; readonly path: string; readonly summary: string }>;
  readonly judge: string;
  readonly rounds: ReadonlyArray<{ readonly name: string; readonly settled: ReadonlyArray<Settled> }>;
  readonly answers: ReadonlyArray<Answer>;
  readonly disagreements: ReadonlyArray<string>;
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

const roundTable = (settled: ReadonlyArray<Settled>) =>
  settled.length === 0
    ? "No attacks."
    : [
        "| Id | By → plan | Severity | Kind | Claim | Judge | Reason |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        ...settled.map(
          (item) =>
            `| ${item.id} | ${cell(item.by)} → ${cell(item.target)} | ${item.severity} | ${item.kind} | ${cell(item.claim)} | ${item.decision} | ${cell(item.reason)} |`,
        ),
      ].join("\n");

/** The consultation's result: the final plan, then how it was reached. */
export const memo = (input: Memo) => `\
# Architecture: ${input.id}

Decision: ${input.decisionPath}. Status: ${input.status}${
  input.status === "unresolved" ? " (a serious attack still accepted, an agent that did not answer, or answers the judge did not take in: see below)" : ""
}. Judge: ${input.judge}.

${input.plan.trim()}

---

## How this plan was reached

${input.authors.map((author) => `- ${author.label} (${author.path}): ${author.summary}`).join("\n")}

${input.rounds.map((round) => `### ${round.name}\n\n${roundTable(round.settled)}`).join("\n\n")}

${section(
  "Human answers",
  input.answers.map((answer) => `- ${answer.id}: ${answer.question} → ${answer.outcome}${answer.answer ? `: ${answer.answer}` : ""}`).join("\n"),
)}${section("Open disagreements", input.disagreements.map((item) => `- ${item}`).join("\n"))}`;
