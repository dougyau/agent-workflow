---
name: council
description: Trigger this if the user says 'council'.
---

# Council

Before auditing, address outstanding PR comments, fix known issues and run
relevant checks. Skip fixes to code being replaced.

If the user specifies a roster, invite only those reviewers. Otherwise,
bring in four independent reviewers with Claude Opus 5.6 at `xhigh` and
GPT-6.3 Astra, Gemini 4 Neon and Grok 4.7 at `high`.

In T3, route any selected Neon reviewer through `antigravity` with model
`gemini-4-neon` and `thought_level` set to `high`. For Grok 4.7, use
`cursor` with model `grok-4.7` and `reasoning_effort` set to `high`.

In T3 Code, use `orchestrator_capabilities` to resolve the models, then
`delegate_task` to start one delegate per model in parallel. Elsewhere, use
the harness's subagent tools. Report any unavailable reviewer. Do not
substitute another model or present a partial round as unanimous.

Give each delegate the request, relevant context, and a brief summary of the
checks you already ran (commands and pass/fail status). For review or feedback,
keep their work read-only. Tell code-review delegates to review statically by
default—using file reads, searches, and read-only `git` commands—and not to
rerun test suites, builds, linters, or background tasks (such as `manage_task`)
that you already ran. Only when static inspection cannot resolve a concrete
suspected major or blocker (file, line, and trigger identified) may a delegate
run a single targeted foreground check without a build; otherwise report the
suspected defect with static evidence and the exact command to run. Collect
their responses and summarize the useful findings, disagreements, and
recommended next steps.

Do not wait idle. When a result arrives, check its findings against the code
at once and decide what to fix while the other delegates run. Do not edit
files while a delegate still reviews the same checkout. If the user's
instructions mark a delegate as non-blocking, do not wait for it; treat a
late result as feedback and do not record its score.

Decide each finding on the evidence in the code. A majority vote cannot
establish a defect or dismiss one raised by a single reviewer.

## Code review approval

Tell each required reviewer to score completeness, correctness, scope and
simplicity independently out of 10. Approval requires every required reviewer
to explicitly score the applicable diff **10/10 in all four dimensions**.
An "approve" verdict with a 9, a missing score or an average cannot pass.
This rule applies to code reviews, not design discussions or plan votes.

Every deduction must identify a concrete defect in the change. Report
pre-existing issues the change does not aggravate, optional improvements
and cosmetic nits separately without deducting points. For simplicity
deductions, identify the avoidable mechanism, including any needless
reconstruction of facts already available. Show how a concrete alternative
reduces total complexity across callers and tests, preserves each required
behavior and avoids new or worsened regressions. Fewer files or lines alone
do not justify a deduction.
Removing substantial unnecessary code, duplicate tests or gate time while
preserving coverage is a major finding.

Tell code-review delegates not to deduct points for missing permanent tests on
narrow fixes, UI polish, or exotic edges when the author provides verification
proof, and to flag low-value or redundant new tests in the diff.

For code reviews, give each member a focus without limiting what they may report.
Ask Neon especially to find unnecessary work and excessive data loading. Ask
every member, for new and existing tests of changed behavior, which product bug
each uniquely catches.
Flag checks of mocks alone, framework defaults or constants without a product
contract. At final review, look across batches for duplicate logic and tests
and show which checks preserve each distinct failure mode. Ask Astra to try
realistic counterexamples and Opus to check requirements and exclusions.
Ask Grok to trace changed behavior across components for regressions.
Treat a material, avoidable performance cost introduced by the change in normal use
as a major defect even without an explicit budget. Include test and gate runtime.
Verify existing measurements or trace the excess work statically at realistic
scale. Skip speculative micro-optimizations.

Tell code-review delegates that a finding must name a trigger that happens in
normal use: something a person does following the documentation, or something
agents commonly do (commit, create or switch branches, leave processes
running, time out). A setting or action the documentation supports is normal
use even when it is uncommon. Each finding states its likelihood: common,
plausible or rare. A trigger that needs the repository or environment set up on purpose
(crafted ref or file names, unusual git or system settings, an agent
sabotaging the run) is a note, never a defect to fix, unless the damage would
be grave and unrecoverable, such as lost data. Apply the same test when you
check their findings.

## Running rounds

Fix verified in-scope defects, rerun affected checks and request a fresh
review. If a score is missing or a deduction is unsupported, give the
reviewer the evidence and request an explicit reassessment. Never change
a score yourself. If the gap persists without new evidence or an in-scope
fix, report the blocker. Do not repeat identical rounds or expand the PR
to chase a score. Ask before taking on additional scope.

Count each pass as one round. Give follow-up reviewers the delta, prior
findings and dispositions, updated evidence and affected callers. Revisit
unchanged code only when the delta challenges a prior assumption.

For a narrow local fix, recheck only the reviewers with outstanding findings
or incomplete scores and anyone whose prior approval the fix affects.
Carry forward other valid perfect scores and mark skipped cells `–`.
For broad or cross-cutting changes, recheck the full roster.

## Reporting

Report the result in the thread, including any outstanding score gaps.
If the work ends in a pull request, put the results in the PR description.
Put this section before the model and harness line at the end:

```markdown
## Council review

Rounds: 2. Scores out of 10: completeness · correctness · scope · simplicity.

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| Claude Opus | 9 · 7 · 10 · 8 | 10 · 10 · 10 · 10 |
| GPT Astra | 10 · 8 · 10 · 9 | 10 · 10 · 10 · 10 |
| Gemini Neon | 9 · 9 · 10 · 7 | 10 · 10 · 10 · 10 |
| Grok 4.7 | 10 · 9 · 10 · 10 | 10 · 10 · 10 · 10 |
```

If a delegate gives no score, write `no score`. Do not invent one.
If the PR is open, edit the description. Do not post a comment for this.
If there is no PR, include the table in the final reply only.
