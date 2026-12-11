---
name: council
description: Trigger this if the user says 'council'.
---

# Council

Before an audit, address outstanding PR comments, fix known issues, and run
relevant checks. Give council the updated implementation; do not defer known
fixes until reviews return. If the user wants to discard the implementation
and explore new ideas, skip fixes to code being replaced.

Bring in two delegates to help with the user's request, usually for review
or feedback. Use one strong model from each of two different providers, at
high reasoning effort. If the user's instructions name council members, use
those. Otherwise pick the latest flagship model from each provider, for
example Claude Opus and GPT Astra.

In T3 Code, use `orchestrator_capabilities` to resolve the models, then
`delegate_task` to start one delegate per model in parallel. Elsewhere, use
the harness's subagent tools. If you cannot reach two providers, or a named
member is unavailable, report it instead of substituting.

Give each delegate the request and relevant context. For review or feedback,
keep their work read-only. Collect their responses and summarize the useful
findings, disagreements, and recommended next steps.

Do not wait idle. When a result arrives, check its findings against the code
at once and decide what to fix while the other delegate runs. Do not edit
files while a delegate still reviews the same checkout. If the user's
instructions mark a delegate as non-blocking, do not wait for it; treat a
late result as feedback and do not record its score.

With only two members, agreement between them is not proof and a split is not
a tie to break by preference. Decide each finding on the evidence in the code.

For a code review, ask each delegate for a score out of 10.
Tell code-review delegates not to deduct points for missing permanent tests on
narrow fixes, UI polish, or exotic edges when the author provides verification
proof, and to flag low-value or redundant new tests in the diff.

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

Rounds: 2

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| Claude Opus | 7/10 | 9/10 |
| GPT Astra | 8/10 | 10/10 |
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
