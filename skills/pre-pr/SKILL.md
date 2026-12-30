---
name: pre-pr
description: Run before every PR creation or push of code for review, including drafts, stacks, updates and requests like "publica en GitHub", "abre el PR" or "push". Also use for readiness checks and pre-pr. Covers project gates, independent council review and native GitHub image/video attachments with gh --attach.
---

# Pre-PR

## When publishing

Run steps 1–5 before creating a PR or pushing code for review, including
tools that do both. Check each stack layer separately. For text or attachment
edits alone on an existing PR, skip steps 1–5.

A publication request includes this check. After step 4 passes and before
step 5, commit only authorized changes, including reviewed fixes. Publish
without asking again on READY_TO_PUSH. On READY_WITH_CAVEAT, proceed only
if the sole limitation is an unavailable optional check and disclose it.
Stop on BLOCKED. A standalone readiness check ends with the report.

## GitHub attachments

For authorized screenshots and videos use native GitHub attachments. Never
create a repository, branch, release or external upload for hosting evidence,
or commit screenshots just to embed them. Check for sensitive content first.

- Where the CLI is permitted, use `gh pr create --attach './screen.png#Search results'`
  or append to an existing PR with `gh pr edit 123 --attach './screen.png#Search results'`.
  Use `gh pr comment 123 --attach ./demo.mp4` for a requested comment.
- Repeat `--attach` for multiple files. For inline placement put
  `![Search results](./screen.png)` in the body and attach the same path.
- Follow the host's PR tool rules. If its creation tool lacks attachments,
  attach to the existing PR through an allowed native operation. If unavailable,
  report the limitation and keep files local.
- Check the published body or comment. A partial upload can exit nonzero after
  creating the PR. Check the returned URL and retry only missing files.

## Scope of the check

You coordinate the scope, order, evidence and verdict. Fix admitted findings.
An independent council reviews the final diff without editing it. A standalone
check never commits, pushes, fetches or changes a remote PR.

Work only on the branch under review and in its worktree. Default to this
thread's checkout. For a stack layer or a finished Ralph run, locate its
checkout with `git worktree list` and verify the branch. Stop if someone
else is changing it. Keep fixes within the requested diff.

## 1. Pin the scope

Record `git rev-parse --show-toplevel`, the branch, `HEAD` and `git status --short`.

For publication, look up the existing PR's actual target through the host.
For a new PR use the requested target, stack parent, documented project
target or confirmed remote default, in that order. Resolve the current base
commit, fetching the target if needed. For an unpublished stack parent use
its reviewed local commit. Never silently retarget a PR.

For standalone checks use local refs only, without fetching. Prefer the
user's base, then the documented target, then an unambiguous cached remote
default (`refs/remotes/<remote>/HEAD`). Only that last choice is provisional.

Never assume `main` or use the branch's upstream as its base. If the target
is missing, conflicts with the request, is ambiguous or has no merge-base
with `HEAD`, ask for clarification and report `BLOCKED`.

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

Reuse a prior council report only if it covers the same base commit and
reviewed diff and every required reviewer scored 10/10 in all four Council
dimensions. A verbal approval or missing score cannot satisfy this check.
Ralph's final review has no scores. Use it as evidence only. Run `council`
on the complete final diff unless a qualifying scored review already covers
it. For a narrow follow-up to a commit with qualifying scores on the same
base, use the closure review below on the full delta and affected callers.
Give reviewers the
scope, the requirements and the user's decisions with where they came from, and
the gate results. Here the council returns scores and findings: it does not edit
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
review while the earlier coverage still holds. Until the final diff has
full 10/10 Council approval, the branch is `BLOCKED`.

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
  run made and the review covered during a standalone check. A provisional base
  can never be `READY_TO_PUSH`.
- `BLOCKED`: no clear base or merge-base, an empty diff, other uncommitted
  scoped changes, secrets or residue, a failed or unavailable required gate, an open
  material finding, or no complete review.
