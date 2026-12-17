---
name: pre-pr
description: Prepare the current branch's diff for its first or a later push or pull request. Pins the base, cleans the diff, runs the project's gates, and gets an independent council review of the final diff, then reports READY_TO_PUSH, READY_WITH_CAVEAT or BLOCKED. Use when the user says 'pre-pr', or asks whether a branch is ready to push or to open a PR. Never commits or publishes.
---

# Pre-PR

You coordinate: you own the scope, the order, the evidence and the verdict. You
fix what the review admits. An independent council judges the final diff and
never edits. Readiness is your assessment, not permission to push: nothing here
commits, pushes, fetches or touches a remote PR, unless the user asks for that
separately.

Work only in this thread's worktree, on its current branch. Stop if someone else
is changing it. Keep changes within the current diff: no features, redesign or
cleanup of unrelated files.

## 1. Pin the scope

Record `git rev-parse --show-toplevel`, the branch, `HEAD` and `git status --short`.

Choose the base from local refs only, in this order:
1. A base the user gave.
2. A target this branch's local guidance documents.
3. An unambiguous cached remote default (`refs/remotes/<remote>/HEAD`), when
   nothing points to another target. This one is **provisional**.

Never assume `main`, never take the branch's upstream as its PR base, and do not
fetch. If the base is missing, ambiguous or has no merge-base with `HEAD`, ask
for it and report `BLOCKED`.

Record the merge-base and `git rev-list --left-right --count <base>...HEAD`
(say so when `HEAD` is behind the base). Read the whole change: commits since
the merge-base, staged and unstaged edits, and relevant untracked files. Read
the diff itself, not a summary or PR prose. An empty diff is `BLOCKED`.

## 2. Clean it

1. Fix known material problems first.
2. One cleanup pass over the whole diff with Ponytail (the `ponytail` skill):
   remove only code and prose that is demonstrably dead, duplicate, temporary,
   experimental or unneeded. Before deleting a test or its fixtures, apply
   `verify-behavior`'s deletion rule: name the guarantee and where it stays
   demonstrated. Keep behavior, distinct tests, validation, error handling,
   security, observability, public contracts and licensing. No line-count target.
3. For durable prose the diff touches (docs, comments, skills), apply `unslop`
   where it helps. Treat any uncertain wording change as semantic.

Classify each cleanup change: **A**, demonstrably nonsemantic (say why;
deleting is not proof), or **B**, possibly semantic or uncertain (logic, state,
lifecycle, concurrency, paths, security, permissions, public output, guidance
that changes permissions).

## 3. Run the gates

After the last edit, run the project's gates as its root `GATES.md` describes,
read through `verify-behavior` (its procedure, order and interpretation of
failures and skips), plus `git diff --check`. Reuse earlier evidence only while
nothing it covered has changed. A check you could not run is unavailable, never
passed. A failed required gate is `BLOCKED`.

## 4. Independent review

Run the `council` skill on the complete final diff against the base. Give it the
scope, the requirements and the user's decisions with where they came from, and
the gate results. Here the council only returns findings: it does not edit
files or a PR description. Reviewers judge; you fix.

Before fixing a finding the council admits, write down the requirement or
guarantee it breaks, its source, the consequence of leaving it, and the
smallest fix. A finding whose trigger needs a contrived setup (the `council`
skill says which) goes in the report as a note and is not fixed here, unless
the damage would be grave and unrecoverable, such as lost data: then it is
material. A council simplicity major counts as material: the simpler version
keeps every required behavior, so fix it. Other improvements and out-of-scope observations do not block readiness
just because they are real; a grave out-of-scope risk (data loss, security) can
block it, but does not authorize an out-of-scope fix. Ask the user before adding
a product guarantee.

After a B or uncertain fix, rerun the affected checks and gates, then run the
council again as a **closure review**: the earlier report, the admitted findings,
the complete fix delta and the current evidence. It checks the fixes and the
guarantees they touch; a new finding blocks only if it shows a regression, a
missed material defect in scope, or a grave risk. An A change needs no new
review while the earlier coverage still holds. A review that failed or did not
cover the final diff leaves the branch `BLOCKED`.

## 5. Final look

Reinspect the whole diff and `git status`: staged, unstaged and relevant
untracked files, generated residue, secrets, unrelated edits. Check a PR
description only if a copy is already in the worktree.

## Report

The status, the base (and whether it is provisional), merge-base and commit
range, the scoped diff, the cleanup (A and B changes), review coverage, each
check with its result, and remaining risks or unavailable checks.

- `READY_TO_PUSH`: nonempty diff, a base that is not provisional, gates pass,
  material findings resolved, the review covers the final diff, the worktree is
  clean (nothing staged, unstaged or relevantly untracked), and
  `git diff <base>...HEAD` is exactly the reviewed diff.
- `READY_WITH_CAVEAT`: no known blocker, but a stated limit, such as a
  provisional base, an unavailable optional check, or uncommitted fixes this
  run made and the review covered (the user commits them). A provisional base
  can never be `READY_TO_PUSH`.
- `BLOCKED`: no clear base or merge-base, an empty diff, other uncommitted
  scoped changes, secrets or residue, a failed or unavailable required gate, an open
  material finding, or no complete review.
