---
name: plan
description: Turn a planning conversation into one complete spec that the ralph loop can execute. Uses an existing architecture memo or runs the `architecture` skill, confirms the shared understanding with the user, then writes exactly one spec. Use when the user says 'plan', asks for a spec, or wants work planned before ralph runs it. Never implements.
---

# Plan

Planning does not authorize implementation. Change no product files. The only
files you write are the `architecture` decision file and the spec.

## 1. Decide the design

If the user chose plan after a consultation or supplied a memo, read it in
full. Reuse it when the decision still matches the request and checkout.

Otherwise follow the [architecture skill](../architecture/SKILL.md) from
step 1 with `thread` set to this thread. Use the spec's id as the decision
id. Skip the workflow only when the user says so or grilling leaves nothing
to design (one obvious shape, no open questions). Say which and why.

When using an existing or new memo, read the final plan, the user's answers
and the rejected attacks before confirmation. Bring open disagreements and
deferred questions to the user in the next step.

## 2. Confirm with the user

Present the whole shared understanding, not a delta of an earlier version:

- the original problem and the minimal fix,
- objective, scope, exclusions, expected behavior, constraints,
- the decisions with their reasons,
- acceptance criteria and how to verify them,
- a **scope balance**: the minimal fix against the plan (areas, surfaces,
  acceptance criteria, rough size), and every requirement whose origin is
  `agent-accepted`, `repo` or `derived`, listed separately so the user sees what
  nobody asked for.

Offer the minimal fix only, the fix plus a chosen subset, or the full plan, and
wait for an explicit confirmation. An earlier request to plan is not that
confirmation. If a material gap appears, go back to grilling instead of
deciding it yourself.

**One plan, one spec.** Never split the work into a spec and a follow-up,
`-extra` or later-phase spec, not for size and not for optional guarantees.
Whatever the user declines goes under Exclusions, with the reason. If the spec
would be too large, ask the user to cut scope; do not move the cut to a second
spec.

## 3. Write the spec

Write it to `.ralph/plans/<id>.md` in the folder this thread works in, unless
the user names another place. Git does not track `.ralph/`: add `.ralph/` to
`$(git rev-parse --git-common-dir)/info/exclude` if it is not there. The file
name, `<id>.md`, is the id ralph uses: letters, digits, `-` and `_`. Do not
overwrite a different spec without permission.

Sections, each with real content (`None` is fine for Exclusions and Non-blocking
uncertainty):

```markdown
# <title>
## Original problem
## Objective
## Scope
## Exclusions
## Expected behavior
## Constraints
## Decisions and reasons
## Acceptance criteria
## Verification
## Source context
## Non-blocking uncertainty
```

- **Original problem**: the reported symptom with its reference, the known cause
  and the minimal fix. End it with `Verified by: #n[, #m]`, naming the
  acceptance criteria that show the fix works.
- **Acceptance criteria**: a numbered list. Tag each item with its origin:
  `[origin: human <ref>]`, `[origin: agent-accepted <ref>]`,
  `[origin: repo <rule>]` or `[origin: derived #k]`. Tag Scope and Constraints
  items the same way. Check each human reference against what the user
  actually authorized. Access to inspect a dependency does not authorize
  changing it. Keep other projects read-only and distinguish suggested
  designs from required behavior. Never infer wider scope from a review.
- **Verification**: the commands and observations that prove each criterion.
  Ralph's final phase checks every obligation here, so make them concrete.
- **Source context**: what a fresh agent needs: files, versions, links, the
  memo's path, and the real decisions with reasons, not a task list. Ralph's
  dispatcher builds the backlog.

Then tell the user the spec's path, and offer to run it with the `ralph` skill.
Do not start ralph without their word.
