---
name: execute
description: Own a request, plan or accepted memo through implementation, integration and verification in this thread, including long autonomous work. Use only on explicit user invocation (/execute in Claude or $execute in Codex).
disable-model-invocation: true
---

# Execute

Only the coordinating thread runs this skill. A mention in a memo, a suggested
route or a delegated brief never invokes it.

## Own the outcome

Stay responsible for the whole request through verification. When continuing from `plan`, use the
agreed outcomes, exclusions and verification as the brief. Check the plan or
memo against the latest user decisions and current checkout. Inspect the diff
and preserve unrelated work.
Identify the observable outcome, exclusions, required checks and the original
baseline for this change. On a resumed branch, distinguish that baseline from today's HEAD.

Treat preservation requirements as constraints. A plan, prior implementation
or review cannot expand scope. Keep agreed outcomes, exclusions and explicit
user choices fixed. Other technical choices remain replaceable. Before changing
adjacent behavior, identify the authorized outcome that requires it or show
a concrete regression your implementation introduces or aggravates relative
to the original baseline.
Prefer undoing your own design choice over adding a workaround when that
still meets the request. Report unrelated defects separately.
If safe delivery requires a scope change, explain why and ask before proceeding.

## Keep going

Use a native goal that matches the request. Create or replace one only on
explicit request. Leave unrelated goals alone. Without a matching goal, keep
working in this thread as far as the runtime allows. Never launch a workflow
implicitly.

For substantial work, keep a short, revisable plan of outcomes in the thread.
Start with the most useful measurement or change. Split, combine or drop work
as evidence changes. A milestone or a delegate's reply is a checkpoint.
Continue with the next useful action without asking for routine confirmation.
Make reversible technical decisions within scope. Ask only for a consequential
choice the user must make, missing authority or a genuine external blocker.

At meaningful checkpoints record verified progress, open work and the next
action in the thread. Apply user steering to pending work and redirect affected
delegates. After interruption or compaction, reconcile the latest request,
checkout, active agents and evidence before resuming. Never assume a prior
completion still holds after a revert. Diagnose failures and change tactics
before retrying. Respect stops, approvals, provider limits and user budgets.

## Implement together

Apply ponytail at full level, lean-implementation, scope-discipline and
verify-behavior yourself. Implement coupled work directly. Delegate independent
outcomes when parallel work saves time or a substantial investigation benefits
from a separate context. Choose concurrency from real independence and capacity.

Share this thread's checkout by default. Give each writer a distinct area,
keep shared integration points with one owner and continue useful work yourself.
Coordinate before overlapping edits. Use a separate worktree only for a concrete
isolation need such as a separate branch or an incompatible experiment.

Honor the user's model choice. In T3, non-Codex coordinators should prefer
Codex (`gpt-6.3-astra`, `reasoningEffort: "medium"`) for implementation when
available. Use native subagents for supported same-provider work. In T3 use
`delegate_task` for other providers, background work or an isolated worktree
(`isolation: "worktree"`). Resolve providers with `orchestrator_capabilities`
and launch independent T3 tasks before blocking calls.

Follow each T3 task's `next`. Yield when only notifications remain. On
notification, read `task_status`, verify the result and integrate it. Never poll.
Fix small issues yourself. For substantial follow-up on the same assignment,
reuse the implementer's thread via `t3_thread_send` or native follow-up.

Give **every implementation delegate** the user's decisions separately from
your technical suggestions, plus exclusions, owned files, acceptance criteria
and a narrow check for its slice. Include these instructions explicitly, even
when the child starts without parent context. Do not ask delegates to load
separate `lean-implementation`, `scope-discipline`, or
`verify-behavior` skill files—the rules below already carry them inline.

> Others may be editing this checkout. Preserve their edits and stay within
> your assigned checkout and scope. If the approach requires changes outside
> that scope, report the evidence to the coordinator and leave those changes to them.
> Apply ponytail at full level if available (reuse if already active at full).
> Read only the files and sections you need; if `.codegraph/` exists, use
> `codegraph_explore` (or `codegraph explore`) first instead of dumping whole
> files. Minimize complexity across callers. Use facts already available
> instead of inferring them from side effects. Reuse coverage and verify the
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
- Other providers: `ponytail`. Trace current behavior before choosing the simplest complete change.

## Review work in progress

At substantial or risky milestones with more implementation ahead, request
one focused read-only review. Exclude unavailable or exhausted models and
models that implemented the changes under review.
Prefer Gemini 4 Neon (`antigravity`, `thought_level: high`) with Claude Opus
5.6 (`claudeAgent`, `effort: xhigh`) as the alternative. Use the sole eligible
model if only one qualifies. When both qualify, prefer Opus only if Neon
has less than 50% remaining and Opus has more. Read `t3 usage limits` in T3.
Use each model's lowest `remainingPercent` across its unexpired weekly and
applicable shorter or model-specific windows. Default to Neon among eligible
models unless both have weekly data checked within the last 20 minutes.

If dispatch fails or the review ends in a provider error, try the other
eligible model once. Never retry a cancellation or a possibly active review.
If no reviewer is available, report the gap and retain the final Council.

Give the reviewer the request, current milestone, exclusions, baseline and
evidence. Exclude pending milestones. Ask for static inspection of the relevant
diff and callers without edits, delegation or rerunning gates.
Ask the reviewer to flag avoidable complexity only with a concrete, simpler
alternative that covers the same cases. Verify findings yourself. Fix
in-scope failures and remove demonstrated excess before dependent work
builds on it. Skip optional improvements. At the last milestone go straight to
final verification and Council.

## Verify and finish

Account for all writers before final checks. Inspect the combined diff against
the original baseline and accepted outcomes. Remove unnecessary mechanisms and
duplicate new tests while preserving distinct coverage. Verify observable
behavior, including affected UI when applicable. Run the project's required
gates on the integrated result, following GATES.md when present, and run
`git diff --check`. Reuse valid results for unchanged inputs.

Before declaring success, require `council` approval of the integrated diff
with 10/10 in every dimension from each required reviewer, even without a PR.
For publication, use the Council in `pre-pr` for this step. Reuse approval
only for the same base and diff.
Give Council the original request, exclusions and verification evidence.
After fixes, rerun affected checks and follow Council's closure review rules.
An intermediate review, missing reviewer or unresolved objection cannot count
as approval. Report any blocker and keep the work open.

Leave changes uncommitted unless the user requested a commit or publication.
Run pre-pr before pushing for review or opening a PR. Finish any requested
publication and follow-up. Report outcomes, delegation, checks and unresolved
limits. Mark only the matching goal complete, once its criteria are verified.
