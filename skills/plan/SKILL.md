---
name: plan
description: Compare independent plans from Opus, Astra and Neon in this thread and recommend one for execute. Use when the user asks to plan work or draft a specification. Planning alone never starts implementation.
---

# Plan

## Establish the scope

Start from the user's original problem, latest decisions and explicit exclusions.
Inspect the current checkout, relevant callers, existing checks and repository
rules. Trace how the affected behavior works today and where the facts
needed for the requested outcome are already available.

Check any supplied memo against the request and the code. Treat previous plans,
backlogs and review findings as evidence. Carry forward only work still needed
for an authorized outcome. Permission to inspect another project does not
authorize modifying it.

Resolve technical questions from available evidence. Ask together only for
decisions that materially affect scope, compatibility or acceptance.

## Compare three independent plans

Stay in this thread. Do not start a workflow. Give three independent planners
the same brief with the original request, constraints, exclusions, relevant paths
and known facts. Leave the solution open. Ask each for a complete plan,
evidence from the checkout, trade-offs and how to verify the result.
Tell planners to minimize total complexity across callers, state and tests.
Prefer using known facts directly. Consider a shared boundary when it
prevents missed paths or inconsistent behavior.
Keep them read-only. No edits, further delegation, builds or test runs.

In T3, resolve the models with `orchestrator_capabilities` and launch three
parallel `delegate_task` calls in the shared checkout. Use Claude Opus 5.6
(xhigh), GPT-6.3 Astra (high) and Gemini 4 Neon (antigravity, thought_level
high). Follow each task's `next` and read `task_status` on completion notices.
Elsewhere use available native delegation. Keep each proposal linked to its
author's thread for the vote.

## Council vote

If all three plans agree on approach, affected areas and observable outcomes,
explain that agreement in one line and skip the vote. With fewer than three
plans, disclose the missing proposals and skip the vote.

Otherwise hold one parallel vote. Use `t3_thread_send` on each original
planner's `childThreadId` (native follow-up elsewhere), retaining context.
Track the returned tasks as above. Give each author only the other two
proposals, labeled without author names. Keep the label mapping per voter
and votes private until all responses settle. Ask for one choice and a brief
reason, weighing total complexity and risk among complete solutions. Allow
“neither” only with a concrete failure for each option. No tools, new
research, self-votes, additions, debate or further rounds.

Check claims and objections against the checkout and user decisions. Even
when all agree, check whether a concrete alternative reduces total complexity
across callers, state and tests while preserving required guarantees and
explicit user choices. For example, use known facts directly instead of
reconstructing them. Explain any simplification you apply to the winning plan.
Discard any plan proven to violate a constraint or miss a required outcome regardless
of votes. A technical preference cannot veto a plan or expand scope.

A viable plan chosen by both other authors wins. Otherwise, including a tie,
skipped vote or missing ballots, choose the simplest viable plan yourself.
If none qualifies, correct the closest proposal or draft one if none arrived.
Verify the correction and label it as yours. Never merge proposals. Report
the tally or reason for skipping, any missing votes, material dissent and
why the selected plan fits. Resolve technical ties without asking the user.

## Hand off to execute

Present one plan in the thread. Keep it proportional to the work. Include:

- The problem, current behavior and proposed change, with relevant code references.
- What must stay unchanged, what is out of scope and any decisions that constrain the solution.
- Observable outcomes and how to verify each, reusing existing checks and required gates.

Explain why any change outside the obvious path is necessary. Leave optional
improvements out. Mention real dependencies, but let `execute` decide task
boundaries, sequencing, parallelism and review timing as evidence emerges.

Save the plan as a file only on request. Use the requested location and
format. Preserve unrelated work. Do not change Git settings to save the plan.
Planning never authorizes product edits.

Identify any decisions still needed. Otherwise offer `$execute` in Codex or
`/execute` in Claude to implement this plan. Only proceed when the user
explicitly invokes it and the scope is settled. A request to plan alone ends
with the plan.
