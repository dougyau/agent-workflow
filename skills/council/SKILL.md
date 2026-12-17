---
name: council
description: Trigger this if the user says 'council'.
---

# Council

Before an audit, address outstanding PR comments, fix known issues, and run
relevant checks. Give council the updated implementation; do not defer known
fixes until reviews return. If the user wants to discard the implementation
and explore new ideas, skip fixes to code being replaced.

Unless the user specifies the members, bring in three independent reviewers
at high effort. Use Claude Fable 5.2, GPT-6.3 Astra and Gemini 4 Neon. In T3,
select Neon through `antigravity` with model `gemini-4-neon` and option
`thought_level` set to `high`. Honor an explicit roster instead of adding
extra reviewers.

In T3 Code, use `orchestrator_capabilities` to resolve the models, then
`delegate_task` to start one delegate per model in parallel. Elsewhere, use
the harness's subagent tools. Report any unavailable reviewer. Do not
substitute another model or present a partial round as unanimous.

Give each delegate the request and relevant context. For review or feedback,
keep their work read-only. Collect their responses and summarize the useful
findings, disagreements, and recommended next steps.

Do not wait idle. When a result arrives, check its findings against the code
at once and decide what to fix while the other delegates run. Do not edit
files while a delegate still reviews the same checkout. If the user's
instructions mark a delegate as non-blocking, do not wait for it; treat a
late result as feedback and do not record its score.

Decide each finding on the evidence in the code. A majority vote cannot
establish a defect or dismiss one raised by a single reviewer.

For a code review, ask each delegate for four scores out of 10: completeness,
correctness, scope and simplicity. Simplicity asks whether this is the simplest
complete change. Code,
abstraction, parsing, configurability, defensive handling or tests that no
requirement needs, or that a smaller equivalent already covers, lower it. Each
such finding names the simpler equivalent and where every required behavior
stays covered. It is major when the simpler version keeps every required
behavior and removes a notable amount of code, tests or gate time; a cosmetic
simplification that removes little is a nit and does not lower the score. A
simplicity score below 10 blocks like any other: fix the finding or show why the simpler
version loses a required behavior.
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
realistic counterexamples and Fable to check requirements and exclusions.
Treat a material, avoidable performance cost introduced by the change in normal use
as a major defect even without an explicit budget. Include test and gate runtime.
Verify measurements or trace the excess work at realistic scale. Skip speculative
micro-optimizations.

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
Count each full review pass as one round.
A fresh review after fixes starts a new round.

If the work ends in a pull request, put the results in the PR description.
Put this section before the model and harness line at the end:

```markdown
## Council review

Rounds: 2. Scores out of 10: completeness · correctness · scope · simplicity.

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| Claude Fable | 9 · 7 · 10 · 8 | 10 · 10 · 10 · 10 |
| GPT Astra | 10 · 8 · 10 · 9 | 10 · 10 · 10 · 10 |
| Gemini Neon | 9 · 9 · 10 · 7 | 10 · 10 · 10 · 10 |
```

If a delegate gives no score, write `no score`. Do not invent one.
If the PR is open, edit the description. Do not post a comment for this.
If there is no PR, put the same results in the final reply only.

If you agree with their recommendations, make the changes and request a fresh
review after. Continue this process until all delegates are satisfied with the
outcome.

Do not let repeated reviews result in scope creep. It is your job to fight to
keep scope limited. Never add tests or extract helpers solely to satisfy
optional nits or chase a higher score once real bugs are fixed.
