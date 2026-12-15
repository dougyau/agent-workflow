---
name: ralph
description: Start the ralph loop, a durable T3 Code workflow that implements a spec one task at a time (dispatcher, worker, gates, council review, commit) in the thread's worktree or on its own branch and worktree. Use when the user says 'ralph', or asks to execute, implement or run a spec through the loop. Also use to check on, answer or resume a ralph run.
---

# Ralph

The ralph loop runs as the T3 Code workflow `ralph`, not in this thread. The
workflow's code orchestrates: each cycle a read-only dispatcher picks one task
from the spec's backlog, a worker implements it, the workflow runs the task's
gates, a council of two providers reviews the change for completeness,
correctness and scope, and the workflow commits it. When nothing is pending, a
final phase runs the project's acceptance commands, reviews the whole branch and
checks every obligation of the spec; what it finds missing becomes new tasks.
By default v3 adds Gemini 4 Neon High via Antigravity to Opus and Astra only
for the final branch review. Opus checks compliance separately.
You start the run, report it, and help the user with it. Do not implement the
spec yourself.

## Before starting

1. The spec is a Markdown file, in the repository or anywhere else (pass an
   absolute path). The run reads it once when it starts and gives its text to
   every agent, so it does not have to be committed. Its file name, without
   `.md`, is the spec id: letters, digits, `-` and `_`. If there is no spec yet, help
   the user write one first: objective, scope, exclusions, expected behavior,
   acceptance criteria, and how to verify. The dispatcher builds the backlog from
   it, the reviews judge scope by its scope and exclusions, and the final phase
   checks every obligation in it, so vague requirements become vague tasks and
   vague checks.
2. The repository must be a T3 project. Run `t3 project add <repo>`. An
   "already exists" error means it is registered, which is fine.
3. Commit the spec if the user agrees. The dispatcher reads the spec from the
   path given, so an uncommitted spec still works but is easy to lose.
4. Choose where the run works. If this thread runs in a linked worktree of the
   repository (`git rev-parse --show-toplevel` is not the main checkout that
   `git worktree list` prints first), pass that folder as `worktree`: the run
   commits on its branch, and the thread shows the work. It must be on a branch
   with nothing uncommitted; if it is not, ask the user to commit or discard
   first, or to run in a new worktree instead. Tell the user not to edit in it
   while the run works: the run discards uncommitted work there. In the main
   checkout, leave `worktree` out: the run makes its own worktree on branch
   `ralph/<spec-id>`, starting from `base` (default: the repository's HEAD).
5. Ask the user whether there are notes the agents need from the first cycle
   that the spec does not say: facts about this host (drivers, tools that are
   missing, slow commands), rulings from an earlier attempt, what an earlier
   attempt learned. Pass them as `notes`. Do not invent notes; none is a fine
   answer.

## Start

```sh
t3 workflow start ralph --key <key> --input '<json>'
```

- `--key` names the run. Starting again with the same key returns the same run,
  even after it ended. Use `<spec-id>-<n>` and a new `n` for a new run of the same
  spec. If the start command itself has to be repeated, reuse the key.
- New runs default to v3. Pending v2 runs keep their original inputs.
- Input (JSON):

  | Field | Required | Meaning |
  | --- | --- | --- |
  | `repo` | yes | Absolute path of the repository (the T3 project). |
  | `spec` | yes | The spec file, absolute or relative to `repo`. |
  | `worktree` | no | An existing linked worktree of `repo` to work in, on its current branch. Default: a new worktree on `ralph/<spec-id>`. |
  | `base` | no | Where the new branch starts, without `worktree`. Default `HEAD`. |
  | `maxCycles` | no | A fixed limit of cycles for this run. Default: 2 per task in the backlog, plus 3, recounted each cycle. |
  | `maxAttempts` | no | Worker attempts per task per cycle. Default 3. |
  | `review` | no | Council reviews of each task and of the final branch. Default `true`. Acceptance and compliance run either way. |
  | `providerPrompts` | no | v3 only. Set to `true` to try role-specific prompts for Claude, Codex and Antigravity. Defaults to generic prompts. |
  | `reviewCachePaths` | no | v3 only. Array of checkout-relative strings naming ignored build or test caches outside the requested output. Pass only paths the person explicitly declares at launch for this run. Never infer, extend or inherit the list. |
  | `maxRepairs` | no | Repairs after the council asks for one, before the task is rejected. Default 5. |
  | `notes` | no | Notes for the dispatcher, workers and checks, ranked like a person's answers: host facts, rulings, what an earlier attempt learned. Added to the backlog once. |
  | `thread` | no | This thread's id, from `$T3CODE_THREAD_ID`. The run sends it each cycle's result, each question and the end. |
  | `dispatcher`, `worker`, `compliance` | no | Models for this run only, as `{ "instanceId", "model", "options": [{ "id", "value" }] }`. |

  Always pass `thread` when `$T3CODE_THREAD_ID` is set.
  Leave `maxCycles` out unless the user wants to cap a run: the default grows
  with the backlog. A run that runs out of cycles ends `partial`; a new run with
  a new key continues from the same backlog.
- Models normally come from the workflow's `models.json`, next to the installed
  file (`readlink -f ~/.t3/workflows/ralph.ts`). Change models there, not per
  run, unless the user asks for this run only.

Reviewed v3 tasks with the default worker start at low effort. The first and
second council repairs use medium and high in the same thread. Gate retries
keep the current effort. An explicit worker keeps its own settings. If an
effort step pauses, check that the server can run T3 0.1.16 or later with
`t3 thread configure` before resuming. Keep `.ralph/briefs/` available while
the run is active. Oversized instructions are delivered there by reference.

In v3, use `notes` for human clarifications. The worker and council apply only
those relevant to the task alongside the spec and exclusions. The dispatcher
names observable results and their sources. The worker updates evidence per
criterion in `work`. The council checks these claims separately from T3's gates.

After a v3 repair, the council can receive verified differences since the
round that requested it. With `reviewCachePaths` omitted or empty, changes to
ignored content outside internal directories force full review. Only declared
caches validated at both rounds can be left out of that comparison. Use exact
paths without globs. Git-visible files and records stay covered. Reviewers and
synthesis see the exclusions. The material includes ignored-file hints.
Different exclusions or an unreliable comparison restore full review.

V3 limits each task review message to 120,000 characters. If the incremental
message exceeds the limit, both reviewers get full review. Ralph may summarize
the full diff and point to the checkout. It never cuts a patch. If the message
still cannot fit, preparation fails. For synthesis, Ralph keeps the reports
intact and can replace the material with checkout instructions. A message that
still exceeds the limit leads to an incomplete review after the checkout check.

If Git cannot list untracked files or summarize the diff in a full v3 task
review, Ralph flags the missing information. Inspect the checkout directly.

The work happens in `worktree` on its branch, or else on branch
`ralph/<spec-id>` in `<repo>/../worktrees/<repo-name>/ralph-<spec-id>`. The
backlog is `.ralph/<spec-id>.backlog.json` in that worktree, kept out of git. The
dispatcher writes each answer to `.ralph/<spec-id>.dispatch.json` there; applied
answers are kept as `.ralph/<spec-id>.dispatch-<cycle>.json`. `.ralph/notes.md`
there holds what the agents learned about the repository (rules, procedures,
host facts, what reviews keep asking for): workers and the dispatcher read it,
workers add to it, and the dispatcher keeps it short. It outlives the run, so
the next run in that worktree starts with it; edit it by hand between runs.
When a spec keeps task output out of git (records, drafts), the dispatcher names
those files as patterns (`records`). The workflow saves them in
`.ralph/<spec-id>.records/` before each task and puts them back when a cycle's
work is discarded, as git does with the code.

## After starting

Report the run id, the branch and the worktree, then end your turn. A run takes
minutes to hours. Do not poll it in a loop and do not edit, commit or check out
anything in its worktree while it runs: the run discards uncommitted work and
undoes any commit it did not make itself. Never start a second run in a worktree
while one is running there.

## Progress in this thread

With `thread`, the run sends this thread a message when it picks a task, after
each attempt's gates, after each review round, after each cycle, before each
question it asks, and when it ends. Each message holds the event as JSON: the
selected task and its gates; an attempt's gate results and what comes next
(review, retry, end); a review round's verdict and each member's scores; the
task's result (commit, attempts, repairs, gates, review rounds) or why it did
not finish; final-phase gaps; a question waiting for a person; or the end. Each
also has the backlog (done, pending with titles, obsolete) and the cycle budget. Show the user what matters, briefly: a compact table for
scores, the reason for a failure, how far the backlog is, what comes next. You
may read files to explain; change nothing and start nothing. The run does not
wait for you: a message goes out while the next agent (worker, reviewers or
dispatcher) works, and a message that waits more than 10 minutes behind another
turn here is dropped.

The user follows the run on the Workflows page (command palette: **Open
workflows**), where each agent's thread can be opened. When the user asks, check
it with:

```sh
t3 workflow show <run>          # status and steps
t3 workflow show <run> --json   # also the result and each step's output
t3 workflow questions           # questions waiting on a person
```

## Questions the run asks

V3 automatically retries one T3 council deadline per task cycle or final
phase when the checkout is verifiably unchanged. It repeats the gates and
full review without spending a repair or changing effort. A progress report
about an incomplete round alone does not mean the run needs a decision.

The run stops and asks a person, under **Needs you**, when:

- the dispatcher could not run at all, twice in one cycle (`dispatch-decide-<cycle>`):
  `retry` (try again in the next cycle) or `stop`. The reason says why, such as
  a brief too long to start the thread. On the last cycle the run stops instead
  of asking;
- a worker reports it is blocked, or a task stalls twice (`decide-<cycle>`):
  `replan` (with a note for the dispatcher, required) or `stop`;
- a review round could not finish (`review-decide-<cycle>-<round>`): `retry`,
  `admit` (commit anyway, reason required), `discard` or `stop`. If a reviewer
  changed the checkout, `retry` and `admit` first run the task's gates again,
  and the attempt is discarded if they fail. In v3, `retry` reviews the full
  change. V3 detects visible edits from passing gates through commit, including
  untracked file mode, type and content changes across a pause. If preparation
  detects an edit, Ralph withholds material and reports “Checkout changed
  after gates” or “Checkout changed during preparation”. An edit after review or
  after the gates pass again for `admit` prompts another decision. An unavailable
  snapshot alone keeps the full review and requires no answer. Inspect spec
  outputs and records directly even when the diff or ignored list is empty.
  Findings and follow-ups from the incomplete round are provisional.
  Reviewers can raise them again. Only a valid round records follow-ups;
- the final phase's review or compliance check could not finish, or v3
  acceptance failed solely because of a timeout or execution error
  (`final-decide-<cycle>`): `retry` (run the final phase again), `accept`
  (finish as complete, reason required) or `stop`. V3 omits `accept` when
  HEAD or Git-visible files changed. Inspect ignored outputs before accepting,
  since the override covers changes while waiting for your answer. Preserve any external edits and
  restore the expected checkout before retrying. Use `replan` with a reason if
  the branch may have caused the timeout or execution error, including
  a missing working directory or a command that exits 126 or 127.

The user can answer on the Workflows page. If they answer in this thread
instead, send their answer for them:

```sh
t3 workflow signal '{"choice":"replan","reason":"<their note>"}' --run <run> --wait <question name>
```

Never choose for the user.

## Paused runs

A run pauses when a step fails (`t3 workflow show <run>` names the step and the
error). Fix the cause if it is outside the run (a missing tool, a broken
`models.json`, an unregistered project), then `t3 workflow resume <run>`. Only
the failed step runs again. Stop with `t3 workflow cancel <run> --reason '<why>'`.

## When it ends

Read the result with `t3 workflow show <run> --json` (`run.result`):

- `outcome`: `complete` (the final phase passed: acceptance, review and
  compliance), or `partial` (cycles ran out). A run that a person stopped has
  status `stopped` instead.
- `done`, `pending`, `obsolete`: task ids. Each done task is one commit on the
  branch.
- `reviews`: the council table of each reviewed task (scores for completeness,
  correctness and scope).
- `final`: the final phase's review (verdict and table), compliance report
  (each obligation with its evidence) and `followUps`: real defects the reviews
  found outside the branch's change, for a person to decide on.

Summarize what was done and what is left. If the user wants a pull request from
the branch, write its description for a reviewer who never saw the run: what
the change does and why, taken from the spec and the diff, then how it was
verified and what is still open, follow-ups included. Leave the run out: no cycles, attempts,
repairs, task ids, per-task council tables or compliance obligations. Only the
final review goes in, as one table under `## Council review` at the end.
