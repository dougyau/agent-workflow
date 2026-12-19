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

Delegate when the work splits into two or more independent slices that can run
in parallel, or a heavy, self-contained slice worth isolating from this thread's
context. This thread coordinates, integrates, resolves conflicts and verifies.
Implement directly here when the change is sequential, tightly coupled, or
limited to one area—avoid paying cold-start delegation overhead without
parallelism.

When delegating implementation from a non-Codex coordinator (such as Claude or
Antigravity), prefer delegating implementation slices to Codex (`gpt-6.3-astra`,
`reasoningEffort: "medium"`) via `delegate_task` when available, unless the user
asks for another provider or model.

Give **every implementation delegate** the relevant decisions, exclusions,
owned files, acceptance criteria and a narrow check for its slice. Include these
instructions explicitly, even when the child starts without parent context. Do
not ask delegates to load separate `lean-implementation`, `scope-discipline`, or
`verify-behavior` skill files—the rules below already carry them inline.

> You share this checkout. Preserve others' edits. Stay within your assignment.
> Apply ponytail at full level if available (reuse if already active at full).
> Read only the files and sections you need; if `.codegraph/` exists, use
> `codegraph_explore` (or `codegraph explore`) first instead of dumping whole
> files. Use the simplest complete change, reuse coverage and verify the
> requested behavior. Add no code, abstraction, parsing, configurability or
> defensive handling that no requirement needs. Unless explicitly required, keep
> a permanent test only if it catches a realistic product bug other checks miss.
> When in doubt, verify temporarily. Run only a narrow check for your slice with
> compact output (no full workspace suite, clippy, or fmt—the coordinator runs
> the full gates). Report files changed, evidence for each assigned outcome, and
> any limitations. Do not delegate, commit, push or start workflows.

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
Leave the diff uncommitted unless the user requested a commit or publication.
For a push or PR request, run pre-pr before publishing. The request covers that check.
