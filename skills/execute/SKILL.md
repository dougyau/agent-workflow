---
name: execute
description: Implement a clear request or an architecture memo directly in this thread. Use only on explicit user invocation (/execute in Claude or $execute in Codex).
disable-model-invocation: true
---

# Execute

Only the coordinating thread runs this skill. A mention in a memo, a suggested
route or a delegated brief never invokes it.

## Establish scope

Use the user's request and accepted decisions. If given an architecture memo,
read it and check it against the current checkout. Keep exclusions intact.
Summarize the observable acceptance criteria. If an unresolved design choice
affects them, ask for that decision and suggest architecture where useful.
For long unattended work that needs durable recovery, suggest plan and Ralph.
Respect the user's route. Never launch another workflow on this advice.

## Implement together

Work in this thread's checkout. Check the existing diff and preserve unrelated
work. Apply ponytail at full level, lean-implementation, scope-discipline and
verify-behavior yourself.

Delegate by default: split the work and hand it to implementation delegates,
in parallel where the parts are independent. This thread coordinates,
integrates, resolves conflicts and verifies. Implement here only when the change
is too small to be worth delegating.

Give **every implementation delegate** the relevant decisions, exclusions,
owned files, acceptance criteria and focused checks. Include these instructions
explicitly, even when the child starts without parent context. If the child
lacks skill discovery, give it readable absolute paths to the installed
SKILL.md files where available.

> You share this checkout. Preserve others' edits. Stay within your assignment.
> Apply ponytail at full level, lean-implementation, scope-discipline and
> verify-behavior. Reuse skills already active at the requested level.
> If unavailable, use the simplest complete change, reuse coverage and verify
> the requested behavior. Add no code, abstraction, parsing, configurability or
> defensive handling that no requirement needs. Unless explicitly required, keep a permanent test
> only if it catches a realistic product bug other checks miss. When in doubt,
> verify temporarily. Run focused checks and report files changed,
> evidence for each assigned outcome, limitations and any missing skills.
> Do not delegate, commit, push or start workflows.

Use the child's ponytail name and include its provider guidance.
- Codex: `$ponytail:ponytail`. Identify an observable check and reuse existing coverage.
- Claude: `ponytail:ponytail`. Locate the task within the agreed scope and exclusions.
- Other providers: `ponytail`. Trace current behavior before choosing the smallest change.

## Verify and hand off

Check the integrated diff against the original outcomes with verify-behavior.
Then judge its simplicity the way the council will: code, abstraction, parsing,
configurability, defensive handling or tests that no requirement needs, or that
a smaller equivalent already covers. Simplify each one while every required
behavior stays covered. Across delegates, consolidate tests that catch the same
product failure. Drop new cases with no clear additional value unless
explicitly required.
Run the project's required gates, following GATES.md when present, and
`git diff --check`. Fix in-scope failures and recheck affected behavior.
Report what changed, which parts were delegated, evidence, gate results and
anything still blocked.
Leave the diff uncommitted. Independent council review belongs to pre-pr.
Only continue to pre-pr or publication on separate user authorization.
