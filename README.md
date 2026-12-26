# agent-workflow

Pitako's workflows and skills, moved to plain T3 Code with Claude, Codex and Antigravity.

The repo has two parts. What decides where something goes is who drives it.

## Install

These steps are written for an agent to follow; a person can run them too.
A `git pull` updates already linked skills and workflows.
Rerun `scripts/install.sh` to link new skills, workflows or agent directories.

1. **Check the requirements.** `t3 --version` must work (T3 Code 0.1.16 or
   later). For Ralph v7, use a build with `T3.step.try` such as
   T3 Code 0.1.17. Ralph uses Git 2.45+
   for offline submodule preparation. `t3 workflow list` must not say "Workflows are off"; if it does, ask
   the user to turn on **Settings → Labs → Workflows** in T3 Code. Do not edit
   T3's settings yourself. Enable `claudeAgent`, `codex` and `antigravity` in T3 for
   the default council (see [Models](#models)).
   Recommended: the [Ponytail](https://github.com/DietrichGebert/ponytail)
   plugin in Claude Code and Codex. In Codex, also open `codex`,
   trust its hooks under `/hooks`, and start a new thread; until then Codex
   agents have its skills but not its session rules. The workflows' briefs ask
   for `ponytail` (dispatcher, worker) and `ponytail-review` (reviewers) when
   the agent has them.
2. **Install from a stable checkout.** Use the clone the user keeps, on the
   branch they want, not a temporary worktree: the links point at this folder.
3. **Run the installer** from the repository root:

   ```sh
   scripts/install.sh
   ```

   It links every `workflow/*.ts` into `~/.t3/workflows/` (or
   `$T3CODE_WORKFLOWS`) and every skill in `skills/` into
   `~/.agents/skills/`. Codex and [Antigravity](https://antigravity.google/docs/skills/)
   read this directory directly. Antigravity gives its own skills in
   `~/.gemini/config/skills/` priority over shared skills with the same name.
   If `~/.claude/skills/` is absent, the installer links it to the shared
   directory. Existing Claude directories receive individual skill links.
   A successful update removes matching old links in `~/.codex/skills/`.

   The installer never replaces a real file or
   folder: it reports it as `skip` and exits 1. If the user has their own
   skill with one of those names, ask before moving it aside.

   Options: `--skills a,b`, `--workflow-dir DIR`,
   `--skill-dir DIR` (replaces the defaults, repeat for several),
   `--uninstall` (removes only links into this repository).
4. **Verify.**
   - `ls -l ~/.t3/workflows/` shows `ralph.ts`, `review.ts` and
     `architecture.ts` pointing here.
   - T3 loads them without restarting. If it rejects a file, the Workflows page
     (command palette: **Open workflows**) shows the error under Definitions.
   - `ls -l ~/.agents/skills/ ~/.claude/skills/` shows
     the skills, including `ralph`, `plan` and `pre-pr`.
     New agent sessions pick them up; running ones may not.
   - Optional: `node --test workflow/test/` (Node 22.18 or later) runs the
     workflow tests.
5. **Tell the user** what was linked and anything reported as `skip` or
   `warn`.

To use it: say "plan" in a thread to plan work into a spec, "ralph" to run a
spec through the loop, "architecture" to settle a design, or "council" for a
review. The rest of this file explains both parts.

## `workflow/`: code drives

Workflows that T3's engine runs (`effect/workflow`): the ralph loop, review,
architecture, pre-PR. T3 loads `.ts` files from `~/.t3/workflows/`, or from the
folder named by `T3CODE_WORKFLOWS`. Subfolders are not loaded as workflows, but
workflows can import from them, so shared helpers live in `workflow/lib/` and
tests in `workflow/test/`.

[Install](#install) links each workflow file; its imports resolve to this
repository.

T3 reloads a workflow file when it or a helper it imports changes. If a change
to `workflow/lib/` does not seem to apply, restart the T3 server.

### Long messages

Ralph and architecture check each composed agent message against T3's
120,000-character limit. When the message still exceeds the limit after the
usual review fallbacks, the workflow saves the full instructions under
`.ralph/briefs/` or `.architecture/<id>/briefs/` in the checkout. The agent
gets the local path and SHA-256 and must verify and read the whole file.
These files can contain the spec, review evidence or previous decisions.
Keep them private and in place until the run finishes. Sending a path avoids
the transport limit. Reading the file still costs tokens.

Standalone `review` checks every member message before starting the council.
If a message exceeds the limit, reference paths in the checkout and retry.
An oversized synthesis leaves the round incomplete and still checks the checkout.

### Provider prompts

Ralph enables role-specific guidance for `codex`, `claudeAgent` and
`antigravity` by default. Set `"providerPrompts": false` to disable it.
Standalone `review` opts in with `"providerPrompts": true`.
Each agent gets its own skill names and reuses skills already active in the
requested mode and level. Reviewers share the same material and criteria.
The synthesizer uses its own provider, even when it defaults to the first
member. Other providers keep generic prompts.

Compare similar runs with the same models and effort. Check missed defects,
unnecessary repairs and total tokens per role before changing defaults.
Different workloads can explain a change in consumption.

### Models

Each agent role takes its model from, in order: the run's input, then
[`workflow/models.json`](workflow/models.json), then the defaults in
`workflow/lib/models.ts`. A model is
`{ "instanceId", "model", "options": [{ "id", "value" }] }`; the effort option is
`effort` for `claudeAgent`, `reasoningEffort` for `codex` and `thought_level` for `antigravity`.

| Workflow | Role | Shipped configuration |
| --- | --- | --- |
| `ralph` | `dispatcher` (writes only its answer file) | Claude Opus 5.6, xhigh |
| `ralph` | `worker` (full access) | GPT-6.3 Astra, medium → medium → high |
| `ralph` | `compliance` (plan mode, final phase) | Claude Opus 5.6, xhigh |
| `ralph` ordinary batches | `ralph.taskMembers` | Gemini 4 Neon high, with Opus xhigh as `ralph.taskFallback` |
| Standalone `review`, high-risk batches and final review | `review.members` | Claude Opus 5.6 xhigh, Astra high and Gemini 4 Neon high via Antigravity |
| Ralph | High-risk and final synthesis | Astra high |
| Standalone `review` | `synthesizer` | `null`: the first member |
| Standalone `review` | `threshold` (every question) | 10 |
| `architecture` | `authors` (exactly two) | Claude Opus 5.6, xhigh, and GPT-6.3 Astra, medium |
| `architecture` | `judge` | GPT-6.3 Astra, medium |

An explicit `members` input replaces the standalone roster. Each council
needs at least two providers. Ralph defaults to one reviewer for ordinary batches.
Multiple providers in `ralph.taskMembers` opt into a council
with `ralph.taskSynthesizer` (default Opus).

For the default Neon/Opus pair, Ralph checks local T3 quota once per ordinary
batch using a short-lived `orchestration:read` session. Below 50% remaining on
Gemini, Opus goes first if it has more remaining. The other model stays as
fallback. Each provider's lowest applicable remaining percentage wins across
reported session and weekly limits. Missing weekly data, expired windows,
snapshots older than 20 minutes or RPC failures keep Neon first. The journal
stores only the choice for repairs and resumes.

Each run reads `models.json` once, in its `models` step, so edits apply to the
next run without a restart and a resumed run keeps the models it started with.
The defaults are explicit because the server default may be a provider without
plan mode, such as Pi.

### `ralph`: the ralph loop

**Ralph v7** is the only registered version. Earlier workflows cannot resume.
Start a new run on the same clean worktree to continue a saved backlog.
The measurement tool can still read historical journals.

```sh
t3 workflow start ralph --key <spec-id> \
  --input '{"repo":"/abs/path/repo","spec":".ralph/plans/<spec-id>.md"}'
```

- `repo` must be a registered T3 project. `spec` is any Markdown file, relative
  to `repo` or absolute. Its filename without `.md` is the spec ID. Pass
  host facts or rulings in `notes`, a list of strings added once to the backlog.
- With `worktree` (an existing linked worktree of `repo`, such as the starting
  thread's), work happens there, on the branch checked out there, from its HEAD.
  It must be on a branch with nothing uncommitted. Without
  `worktree`, work happens on branch `ralph/<spec-id>` in
  `<repo>/../worktrees/<repo-name>/ralph-<spec-id>`, from `base` (default HEAD).
- The backlog is `.ralph/<spec-id>.backlog.json` in that worktree, kept out of
  git. It survives between runs and can be edited by hand between them.
- Keep the spec readable and unchanged for the run. Agents receive its path
  and the references relevant to their work. Give the workflow exclusive use
  of its checkout. Keep intermediate commits local until the final check passes.
- To continue a cancelled run, inspect any uncommitted work first. Start a
  **new key** with the same spec and clean linked worktree, keeping the original
  backlog. Ralph checks that the base and completed commits belong to the
  branch history. Ralph can reuse a saved plan when HEAD, spec, notes
  and backlog still match its checkpoint and no final gaps remain. Otherwise
  Ralph replans.
  For a paused run, [diagnose the failed step](skills/ralph/SKILL.md#paused-runs)
  before resuming its journal.

#### Scheduling in v7

The planner defines independently verifiable objectives. Workers decide
how to meet them. Ralph chooses ready tasks in longest-chain order. Use
`dependsOn` when a task needs another task's result. Declare critical shared
inputs in `reads` and authorized edit scopes in `writes`. Use exact relative
paths or directory prefixes ending in `/**`. Shared reads are safe. Two
workers can share a directory scope in isolated checkouts. A claim on
a specific file blocks another worker from claiming it, even through a
directory scope. Writes also conflict with another worker's declared inputs.
Ralph checks the actual changed files against the scopes and each other
before integration.

Use `serialReason` for work that cannot run in isolation or has no declared
writes. A shared verification step alone does not require serial execution.
High-risk work stays isolated. V7 can implement independent visual changes
together and inspect them on the integrated commit.

On new runs, a normal objective that needs the main checkout can start
one group of independent workers during its first probe or verification.
Ralph reserves one slot for the owner and uses the remaining batch and
host capacity for detached edits. Required checks that reserve `idle-host`
run without peers. If the owner declares tracked edits, Ralph defers
peers with metrics, evidence or an `idle-host` reservation. Workers whose reads or writes conflict
with the owner stay out. Probes, gates and staging share a resource queue.
Ralph waits for both sides, commits the owner first and verifies compatible
edits against the resulting base. A changed base invalidates measured
previews. Repairs and high-risk work stay isolated.

Ralph queues up to six compatible objectives. As a slot opens, another
queued worker can start. Ralph still collects the group's results before
integration. Each detached checkout under `.ralph/worktrees/<poolId>/`
belongs to this run. Ralph resets tracked files between objectives and can
retain ignored build caches. Local builds and probes are allowed there.
Put required shared checks and measurements in gates.

A worker can request helpers through Ralph when capacity allows. Helpers share
the worker's checkout. They can investigate read-only or edit disjoint parts
of the assigned writes. Ralph runs one level of helpers and resumes the
owner to verify and consolidate their work. Helpers use spare capacity within
the execution budget. Workers must not launch other agents directly.

To return an ignored file, list its exact relative path in the assignment's
`evidence`. In v7 Ralph adds the file to `writes` and checks that a pattern
in `records` covers it. Use regular files up to 10,000,000 bytes each.
Ralph copies the declared outputs into the run
checkout for validation. Keep explicit acceptance gates for these outputs.

Each assignment lists `exclusive` resource names for validation. Two workers
can edit independently and take turns using a test database. A gate can
narrow its reservation with `resources`, a subset of `exclusive`. Use `[]`
only for independent commands. For idle-host measurements, give every
competing check the same key. Reservations depend on consistent names within
the run. They cannot exclude unrelated processes on the host.

When a worker needs a shared resource to investigate a change, the v7
owner can return `status: "continue"` with a `probe` instead of helpers.
Supply a foreground Bash `command` with `resources` (empty for private work), or use
`probe.phases` for up to eight ordered commands in one request. Each phase
lists its resources from `exclusive`, the reserved key `idle-host`, or an
empty list for private work. Ralph validates the entire request before
starting. Separate shells share files and project defaults, then release
their locks after each phase. The first failure stops the sequence. T3
journals each phase and resumes the owner once. Each attempt starts with
three requests per owner and 15 minutes of execution per request, excluding
queue waits. New runs allow up to six requests per owner. Two distinct,
nonempty stdout results from successful phases in the first three requests
earn a fourth. Each extra request must add a new successful result to earn
another. A malformed request earns nothing. Replaying the journal restores
the same budget. Output variation is only a progress signal. Print concise,
stable evidence of completed work. A probe cannot replace a required gate.

Keep private preparation and reporting outside the timed phase. Use
`idle-host` for sensitive measurements. It fences probes, early gates
and staging in the wave while agents can keep editing. Ralph samples
host CPU every 500 ms for up to five seconds. It requires three consecutive
samples within budget before starting, then
subtracts shell CPU time from average host activity over the command.
The default outside CPU budget is 20% of logical cores with a floor of
half a core. Set a positive `RALPH_QUIET_CORES` in the workflow server
environment to override it. Missing accounting or excess activity
invalidates the measurement. Discard any output from that trial.
CPU work in an existing daemon counts as outside activity.
This estimate can miss short spikes, GPU and I/O contention. It cannot
prevent external processes or direct agent commands from running.

On new runs Ralph releases the reservation when the command ends and
requests the next turn without waiting for a round of peer responses.
If T3 needs to replay a suspended run, it can delay that turn until
protected commands and their queued reservations finish. Each worker can request another probe, run local gates
and repair its changes while peers are still editing. Waiting commands
follow critical-path priority when a resource becomes available. Runs
already in progress keep their scheduling.

Ralph stages each completed objective in a private Git index. The next
independent objective can use the freed capacity up to the six-objective
batch limit. Each worker retains its own checkout. The journal records each
tree transition so replay can recover the candidate even when workers finish
out of order. The main checkout, commit and batch review wait for all writers.

Keys are shared by default. Use `local:<key>` only for state private to
each detached checkout. Integrated gates still share that key. Keep shared
services and external paths under shared keys. Split private preparation
from the command that needs a shared resource when possible.

The planner can set `probeEnv` to a list of literal project defaults such
as `[{"name":"TOOL_VERSION","value":"stable"}]`. Ralph exports them after
shell startup for probes only. Keep secrets out of plans. Include any
task-specific setup in the command.

Set `reusable: true` only on deterministic, read-only task gates. Gates with
identical resource locks can share a result within one verification. Inputs must be tracked sources and a fixed environment.
To run a shared gate early in a worker checkout, also list every tracked
input in `inputs` as a repository-relative path or `directory/**`. Include
configuration and dependencies. Only opt in for checkout-independent checks.
Ralph compares the command, environment and declared Git entries against
the integrated candidate. A change forces a fresh check. Leave checks of
generated artifacts, external services and mutable state fresh.
Only lock-free gates can reuse a pass across attempts in the same run. This requires matching checkout state,
environment, directory, command and timeout. Metric and acceptance commands
always run fresh. In the journal, inspect `cpuMs`, `waitMs` and `reused`
when present. A missing CPU measurement means unknown.

At completion or the cycle limit Ralph tries to remove the pool. Inspect
the cleanup result for leftovers. A stop or cancellation may leave detached
worktrees. Preserve the checkout if any worker may still be writing.

Workers get independent submodule indexes and detached HEADs. Ralph tries
copy-on-write for clean matching checkouts and otherwise checks out the
pinned commit from local Git objects. Only paths listed in an assignment's
optional `submodules` array can trigger a shallow download when missing.
Submodule edits and setup failures fall back to serial work.
In the run checkout, wave verification tolerates untracked build outputs
inside submodules when the project ignores them. It still checks tracked
edits and moved pins, even under `ignore = all`.
Ralph can restore an incidental staged gitlink when the
clean submodule matches the base and all other edits match the candidate.
It reports recovery to the originating thread. Unresolved verification
drift preserves the checkout and opens a retry or stop decision.

In v7, task gates with explicit `resources: []` can run in the worker
checkout before integration. If a gate fails, Ralph can send that worker
one repair request while retaining the other results. One integrator checks the
combined change in the run checkout and commits passing tasks together.
If a combined failure persists, Ralph can retry tasks separately.

Gate and metric shells prefer the Cargo shim at
`$HOME/.local/share/mbx/bin/cargo` when it is executable. This lets plain
`cargo` commands use the mbx cache even when login scripts put rustup first.
Without the shim Ralph keeps the login shell's PATH.

Capacity steps record the selected limit alongside the individual CPU,
load, memory, disk and configured limits and the quota decision when consulted. With fresh T3 quota
data, Ralph allows up to six execution agents below 50% usage, two from 50%
and one from 80%. Unknown quota caps concurrency at two. A solo review can use one slot
while workers prepare at most one objective per remaining slot. Ralph checks the actual reviewed diff,
declared reads and evidence paths for overlap. The review waits for these workers
before repairs, with a 15-minute timeout per concurrent worker. Ralph reapplies
compatible edits after repairs and reruns gates on the new base.
It replans execution of previews with affected reads, declared metrics,
evidence or a declared or observed idle-host reservation. Final acceptance and compliance still run on the integrated branch.

When the supervisor confirms a decision is local, independent components can
finish before Ralph asks the user. Global or unsafe stops cannot be deferred.

#### Planning, batches and review

1. The planner uses static analysis and existing evidence. It defines gates
   without running them and schedules runtime investigation as tasks. Ralph
   validates the plan after each submission, including corrections.
   The planner maps spec obligations to tasks, dependencies, observable
   results and gates. It identifies components, high-risk tasks and acceptance
   commands that can run early. Ralph checks the map. A blocked task, exhausted repairs or a final gap can
   bring the planner back.

   V7 gives the planner pending work and summaries of completed tasks.
   The full spec and backlog remain available. When the checkout has a
   CodeGraph index, Ralph asks the planner to use it first to locate code
   and callers.
   With a prior plan for the same spec, even the first cycle can use
   `delta: true`. Omitted fields carry forward and each supplied list
   replaces the previous list. Ralph can ask once for a better grouping
   when even one eligible objective is blocked and capacity remains.
   Conflict reports identify the overlapping paths. Declare reads for
   dependencies on file contents and keep general guidance separate.

2. A worker implements one task. Ralph runs its gates and commits passing
   work. New plans group up to six ordinary tasks and close the batch after a commit
   brings the cumulative diff to 1,000 changed lines or more.
   Replays keep the limits recorded at planning time.
   The planner reassesses each pending task by its expected changes. Tests of
   sensitive code alone are ordinary. Changes to security, persistence/storage
   format, migrations, concurrency or external/public contracts get an isolated
   review.
   Before making such a change, an ordinary worker can return `escalate`.
   Ralph discards the attempt, reviews any preceding batch and retries the
   task separately with the reason and adaptive high effort. Escalating a
   batch repair sends the findings and reason back to planning.
3. At a batch boundary Ralph runs applicable acceptance commands and the
   reviewer checks the committed range. Ordinary solo reviews and high-risk
   batch council members are static: Ralph already ran each task's gates
   before committing and any applicable checkpoints at HEAD, so batch
   reviewers inspect the diff, spec and code without running builds or test
   suites (a high-risk synthesis may run one proposed foreground command when
   static checks cannot resolve a major or blocker). A single reviewer sends scoped
   blockers, majors and minors with a cited requirement straight to repair.
   Other minors become follow-ups. Only councils use synthesis.
   If the solo call fails, the other reviewer takes over once unless the call
   was cancelled or may still be running. Council
   members, synthesis and compliance retry a transient failure once after
   15 seconds, keeping successful peers. A failed acceptance assertion gets
   one local repair within budget when the batch owns the checkpoint or
   covers the whole branch. Other defects go to the planner. Scores are diagnostic. Nits alone
   require neither synthesis nor repair. One worker handles the batch's
   accepted findings together. Ralph reruns the affected gates and gives
   the reviewer the repair diff to check.
   For visible changes and explicit visual requirements, the planner maps
   each reference or interaction to tasks in `visual` with a stable ID,
   surface (`web`, `tui`, `desktop`) and scenario.
   Ralph checks that listed reference files exist and are nonempty. The
   inspector checks which states they show. For uncovered states the inspector
   checks fresh captures against observable requirements. Missing comparisons
   required by the spec or user still block closure. Waiting notifications include
   the full reason alongside the short title.
   Workers check the affected flow. Once its tasks finish, a separate inspector
   (the Codex council member, otherwise the worker model) exercises it on
   the committed batch with synthetic data. The council shares the result.
   Missing tools or required evidence pause verification. Visual repairs must
   cite an unmet requirement or a regression introduced by the branch. Other
   findings stay in follow-ups with capture paths. If the same scene prevents
   three consecutive final closures, Ralph asks for a replan with a reason or
   a stop before adding more work. Local repairs and retries do not count as
   separate closures.
   Non-UI plans use `visual: []` and launch no inspector.
4. At the first closure Ralph runs all acceptance commands, then reviews branch
   integration. Opus also audits the entire original spec in its final
   council turn. It derives obligations from the spec, including anything
   the planner missed, then maps evidence back to every planned obligation.
   An empty backlog only triggers verification. Missing coverage or evidence
   blocks completion, and synthesis cannot dismiss spec gaps. A custom
   compliance model takes its provider’s seat or joins if absent.
   The first final council reviews the entire branch diff. After repairs,
   including those assigned by a replan, it checks the delta from the last
   completed final review, affected callers and integration risks. It can
   inspect the full range as needed. Retries retain the original range.
   Journal replay restores the range. A fresh run starts with the full diff.
   For localized repairs the planner may list independent acceptance gates
   in `deferUntilApproval`. These run after a clean review, before any minor
   waiver or delivery. Every acceptance gate must pass on the delivery commit.
   Compliance can reuse the last validated inventory, checking gaps, changes,
   dependencies and uncertain evidence again. Every audit returns full coverage.
   High-risk work clears the prior evidence used for incremental checks.
   The first final visual inspection covers all scenarios. Later inspections
   must recapture affected scenarios and justify any reuse against the diff.
   `final.visual` records the verified commit, observations, capture commits,
   paths and SHA-256 hashes. Keep the ignored `.ralph/visual-*` directories
   until review finishes. Ralph checks the files again before delivery.
   Final technical review sends minors explicitly marked as lacking a requirement
   to follow-ups. Two providers reporting the same reproduced major or blocker
   (same location, claim, dimension, severity, requirement and reproduction)
   trigger one repair. Astra arbitrates remaining findings using the Git range,
   scope and evidence, without another copy of the patch or member summaries.
   The original spec audit remains independent of these decisions.
   A single batch uses that final review once. For multi-batch work, the
   planner routes integration findings to tasks with the relevant gates.
   Confirmed gaps survive a failure of the other verification.
   The backlog keeps final review discards with their evidence, rationale
   and commit, even without a follow-up. Batch scope decisions cannot
   exclude findings from integration review. Reviewers, synthesis, compliance and the
   planner must cite new evidence, relevant code changes or demonstrably
   greater impact to reopen them. A discard cannot waive a requirement.
   Changing the spec clears these decisions.
   Ralph records minor deviations that synthesis explicitly defers, including
   the requirement, commit and rationale. Reviewers need new evidence or
   increased impact to reopen them. Compliance still checks every requirement.
   It identifies unchanged minor deviations by their position in the saved
   list. New gaps and confirmed major defects go to repair first. When only
   deferred deviations remain, new runs can consult the supervisor once
   for a repair plan if a cycle remains. Only the user can accept a deviation.
   If Ralph still needs a decision, choose `replan` to fix them, `accept` with a reason
   for this commit, or `stop`. Accepted gaps stay visible in the final report.
   Older free-text follow-ups alone cannot authorize an exception.
   Include explicit checks for
   ignored deliverables in the acceptance commands. Git diffs omit those
   files. Only declared records have rollback protection within the size limit.

The default worker uses medium effort for implementation and the first
repair, then high for the second. High-risk tasks start at high. Gate retries keep the current
effort. An explicit worker or `ralph.adaptiveWorker: false` keeps effort
fixed. Defaults are `maxAttempts: 3` per task, `maxRepairs: 2` per batch and
a growing cycle budget of two per task plus three unless `maxCycles` is
set. With `review: false`, acceptance and compliance still run.
Pass `thread` for visual progress in T3 and read-only investigation of worker
blocks. In v7 the first worker can start while the thread renders the plan.
Steering sent after dispatch takes effect at a later safe point.
The thread checks the source of any claimed approval requirement and
can replan diagnosis of failed tests without relaxing checks. Ralph snapshots
declared records from unsuccessful attempts except risk escalations under
`.ralph/attempt-*/` before restoring the checkout. The usual record size
limit applies. The supervisor follows the Ralph skill and chooses among
the actions offered for each incident. After a failed technical retry,
new runs allow one more decision on that commit. The supervisor can replan
or retry with fresh evidence. Unresolved conflicts,
exceptions and uncertain decisions go to **Needs you**. Set `supervise: false`
for notifications only.

New supervised runs wait 15, 30, 60, 120 and 240 seconds between attempts
when only timing is invalid and the checks left the checkout unchanged.
Only skipped measurements and invalidated successes qualify. A serial
worker can use the wait for one compatible detached wave, which finishes
before the next measurement. Acceptance checks retry on the clean commit.
T3 journals the waits and results so replay preserves the retry budget.

After setup, the originating thread can authorize up to two retries of a
failed operation with fresh evidence. For transient problems it can schedule
up to four reassessments per consultation. The two consultations share
15 minutes of scheduled delays, including a 30-second cooldown when available.
Command and diagnosis time are separate. Setup keeps its single retry.
Ralph checks the incident ID, reason and evidence. When the issue persists,
the reply is missing or the operation is unsafe to retry automatically, Ralph
opens **Needs you** with the failure and offers retry or stop. The decision
remains visible even if the thread notification fails. If T3 itself pauses
the workflow, the supervisor cannot act inside the paused run. Check the
journal and follow the [recovery procedure](skills/ralph/SKILL.md#paused-runs)
from the originating thread. You can request [scheduled pause checks](skills/ralph/SKILL.md#independent-pause-checks)
there. Each check uses a supervisor turn, by default every ten minutes.

#### Steering supervised runs

Use [the supervisor procedure](skills/ralph/SKILL.md#steer-an-active-run)
to append `finding`, `replan`, `prioritize` or `hold` to `.ralph/comm.jsonl`.
Keep durable project knowledge in `.ralph/notes.md`. The setup step supplies a
unique `commId` when a thread is attached and supervision is enabled.

Ralph reads complete lines at dispatch, before integrating a wave, before
gates, around review and before declaring success. The journal records each
valid message ID once. Malformed, oversized, duplicate and other-run messages
are ignored. A hold opens a T3 question. Resume checks for further messages.
Agents and gates already running finish their turn.

Findings and replan requests invalidate pending speculative work. Ralph
verifies already integrated work and reviews committed batches before
replanning. A late request prevents successful closure until the planner
has considered it. The cycle limit still applies. At completion, partial
completion or an explicit stop, Ralph archives the inbox as
`.ralph/comm-<commId>.jsonl`. External cancellation can leave the inbox
in place. A new run ignores those messages.

#### Probe timing

```sh
t3 workflow show "$RUN_ID" --json | node scripts/measure.ts --timing
```

Queue, quiet checks and execution are summed across measured phases.
Compare `measured` with `phases` for export coverage. Missing results
leave totals null when no phases have timing data. Dispatch delay runs
from the last phase ending to the resume step starting. Concurrent waits
can overlap, so the totals can exceed elapsed time.

#### Compare exported Ralph journals

Use only authorized local exports. From the repository root, pass one JSON
file per run, keeping the original entry order. Each file has numeric
`version` (2 through 7), a unique string `runId` and an `entries` array of
`{ "kind": "step", "name": "...", "result": ... }` or agent entries in the
same shape. Keep `options.brief` or the harness's top-level `brief` when
available. Progress notes are optional. Keep exports outside the repository.

```sh
node scripts/measure.ts /path/to/v2.json /path/to/v3.json
node --test workflow/test/measure.test.ts
```

For token comparisons, optionally include `totalTokens` on each agent entry.
Supply a final, non-overlapping total for that step across all attempts and
descendants, counting cached and reasoning tokens once. Omit it if the exporter
cannot establish that total. The report groups `usage` by role and shows
`known` out of `steps`. A partial group has `tokens: null`. Message bytes
cannot establish provider usage or subscription cost.

V4 through v7 group usage by role and provider from `options.model.instanceId` or
`model.instanceId`. Keep thread IDs in exports to attribute continuations.
Missing providers appear as `unknown`. These versions report batch totals for
committed tasks, review rounds and completed repairs. Their task-cycle
metrics are empty because Ralph reviews batches. Use the following task-level
comparisons only for v2 and v3.

The JSON report lists runs in argument order and numbers tasks within each
run. It keeps the first occurrence of each step name and excludes branch
reviews. Compare the following distributions by version.

- For each reviewed cycle, compare progress attempts and repairs with worker
  calls, newly recorded `review-revise` history entries and observed repairs.
  A repair requires a revise verdict and a later worker attempt. The first
  subsequent prepare counts once even after intervening retries or failed
  gates. A retry after an incomplete review on the same attempt is technical.
  Check `withoutReview` for repairs that ended before another review. Only
  closed cycles with known attempts and verdicts enter the run's mean repairs
  and fraction of cycles with multiple repairs.
- Inspect UTF-8 message bytes in member order, missing briefs, absent checks
  and prepares without successful responses from every member. Compare
  `v3.share` across exports using all post-repair prepares as the denominator,
  including full fallbacks and prepares with unproven delivery. Unrecognized
  fallback reasons are grouped as `other` to avoid printing private paths.
- For adjacent rounds, divide repeated changed lines by all changed lines
  in the second prepared patch. Match path, sign and exact text, counting
  each occurrence at most once in each patch. Keep summaries, non-comparable
  pairs and empty denominators separate. Compare exact included claim text
  using reports and synthesis decisions. Text overlap alone says nothing
  about correctness or time saved.

`null` marks unavailable or inapplicable measurements. Check coverage before
comparing runs. No new runs or savings threshold are required.

### `review`: council review

The council skill (below) as a workflow, for automated use: members from at
least two providers (see [Models](#models))
review the same target in parallel, in plan mode, without seeing each other.
Each scores four questions out of 10 (completeness, correctness, scope against
the brief, and simplicity: whether a smaller equivalent would meet it) and
returns findings; a score below 10 needs a finding. If there are
findings, a synthesizer checks each one against the code and gives it a
disposition (`include` / `discard` / `uncertain`); evidence decides, not
agreement. One run is one round:

- `admit`: nothing to fix and every score at least `threshold` (10).
- `revise`: at least one in-scope defect, missed requirement or out-of-scope
  change to fix.
- `contested`: nothing to fix, but a member scored below the threshold.
- `conflict`: the brief cannot be met as written; a fix of the target cannot
  satisfy it.
- `incomplete`: a member or the synthesis failed, or a reviewer changed the checkout.

The result includes the council table for a PR description. After fixing,
start a new run with `prior` describing what was admitted, discarded and
changed.

```sh
t3 workflow start review --key <name> --input '{"project":"/abs/path/repo",
  "target":{"kind":"diff","reference":"what this is","base":"main"},
  "brief":"requirements, non-goals and verification done"}'
```

`target.kind` is `diff` (the checkout against `base`, uncommitted changes
included), or `plan`, `solution` or `codebase` with the text or paths in
`target.material`. `checkout` reviews a worktree instead of the project root.

### `architecture`: one plan for a decision

Two architects from different providers each write a plan for the decision in
a Markdown file, then each attacks the other's plan. A strict judge checks every
attack against the code, accepts, rejects or marks it uncertain, and writes one
plan. Then both architects attack that plan and the judge fixes it, round after
round, while it accepts a blocker or major attack, for at most 5 rounds
(`maxRounds`). The result is `.architecture/<id>/memo.md` in the checkout: the
final plan first, then each round's attacks with their dispositions, the
person's answers and the open disagreements. Outcome `complete`, or
`unresolved` when the judge still accepted serious attacks after the last round,
an agent did not answer, or the judge did not take in the person's answers.

- Always one plan: the briefs forbid splitting the work into a plan and a
  follow-up or `-extra` plan, and an option the person declines goes to the
  plan's "Not in this plan".
- The architects and the judge run with full access because Claude's plan mode
  writes outside the checkout; each may write only its own file under
  `.architecture/<id>/`, which git ignores. If anything else in the checkout
  changes, the run stops; nothing is reverted.
- Questions only a person can settle go to the thread named by `thread` (the
  thread that started the run): it asks them in its chat, the run waits for the
  answers, and the judge updates the plan. The same thread is told when the memo
  is ready. Without `thread`, or if that thread is gone, they go to **Needs
  you**.

```sh
t3 workflow start architecture --key <id>-1 --input '{"repo":"/abs/path/repo",
  "decision":"/abs/path/.architecture/<id>.md","thread":"<T3CODE_THREAD_ID>"}'
```

Optional: `checkout` (a worktree to read instead of `repo`), `previous` (the memo
of an earlier consultation), `maxRounds`, `authors`, `judge`. The `architecture`
skill writes the decision file and starts the run.

Tests: `node --test workflow/test/`.

## `skills/`: the conversation drives

Skills an agent reads inside a thread. The layout is flat, one level deep
(`skills/<name>/SKILL.md`), because that is how Claude Code, Codex and
Antigravity find skills. [Install](#install) links them.

Four skills drive the workflows from a thread:

- `ralph` starts the `ralph` workflow for a spec (with the `t3` CLI, since T3
  does not give agents in threads its workflow tool), reports the run, relays
  answers to the run's questions and summarizes the result.
- `council` is the review on its own: say "council" in a thread and that
  thread orchestrates three delegates by default from different providers, checks their
  findings and fixes in rounds. The `review` workflow does the same with code
  in charge of the rounds. Ralph reviews committed batches.
- `architecture` anchors the problem, scouts the facts with read-only
  subagents, grills the user (`grilling`), writes the decision file and starts
  the `architecture` workflow with `thread` set, so the run's questions and its
  memo come back to the same thread.
- `plan` runs `architecture`, confirms the shared understanding with a scope
  balance, and writes exactly one spec for `ralph`. Declined scope goes to the
  spec's Exclusions, never to a second spec.

For a standalone consultation, the judge suggests a route and explains why.
You choose whether to proceed.

- For bounded work, use `/execute` in Claude or `$execute` in Codex with the
  memo or a clear request. The [execute skill](skills/execute/SKILL.md) delegates
  parallel or isolated slices (preferring Codex when available from non-Codex
  coordinators), implements coupled or single-area work directly, simplifies the
  integrated diff and runs project gates. By default the changes stay uncommitted.
- For long, unattended work, `plan` can reuse the current memo to write the spec.
  Start `ralph` when ready. It records progress across sessions.

A request to publish a PR includes `pre-pr`. The skill checks the base,
cleans the diff, runs project gates and obtains an independent council review.
A standalone readiness check stops after reporting the verdict.

For agents that select skills automatically, include this rule in their
always-loaded instructions so short requests also trigger the check.

> Before opening any PR or pushing code for review, run the pre-pr skill
> for each branch, including drafts, stacks and updates. A request to publish
> includes this check. Use native GitHub attachments for screenshots and
> videos (gh pr create/edit/comment --attach where permitted). Never create
> a repository or commit evidence solely to host attachments.

Ralph and direct implementation keep permanent tests that catch a realistic
product failure other checks miss or that the project explicitly requires.
Use temporary checks when the added value is unclear. Every council member
scores simplicity and reviews tests of changed behavior, and the final council
looks for duplication across batches.

The rest are skills an agent loads on its own: investigation (`how`, `why`,
`blast-radius`, `investigate-first`), design (`architecture-design`), the 20
`principle-*`, writing (`technical-writing`, `unslop`), languages (`rust-*`,
`typescript-best-practices`), verification skills for an app
(`create-verification-skill`, `maintain-verification-skill`) and `reflect`.

The agents the workflows start load these skills by name when they have them:
`verify-behavior` (worker, reviewers, synthesis, compliance) and
`scope-discipline` (dispatcher, worker, reviewers, synthesis), plus Ponytail's
`ponytail` and `ponytail-review` from its plugin.

Attribution for third-party skills: [THIRD_PARTY.md](THIRD_PARTY.md).
