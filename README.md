# agent-workflow

Pitako's workflows and skills, moved to plain T3 Code with Claude, Codex and Antigravity.

The repo has two parts. What decides where something goes is who drives it.

## Install

These steps are written for an agent to follow; a person can run them too.
A `git pull` updates already linked skills and workflows.
Rerun `scripts/install.sh` to link new skills, workflows or agent directories.

1. **Check the requirements.** `t3 --version` must work (T3 Code 0.1.16 or
   later). `t3 workflow list` must not say "Workflows are off"; if it does, ask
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

Ralph v4 enables role-specific guidance for `codex`, `claudeAgent` and
`antigravity` by default. Set `"providerPrompts": false` to disable it.
Ralph v3 and standalone `review` opt in with `"providerPrompts": true`.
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

| Workflow | Role | Default |
| --- | --- | --- |
| `ralph` | `dispatcher` (writes only its answer file) | Claude Opus 5.5, high |
| `ralph` | `worker` (full access) | GPT-6.3 Astra, medium → medium → high in v4 |
| `ralph` | `compliance` (plan mode, final phase) | Claude Opus 5.5, high |
| `ralph` ordinary batches | `ralph.taskMembers` | Claude Opus 5.5 and GPT-6.3 Astra, both high |
| Standalone `review`, high-risk batches and final review | `review.members` | Opus and Astra plus Gemini 4 Neon via Antigravity, all high |
| Ralph v4 | `ralph.taskSynthesizer` for ordinary batches, `review.synthesizer` for high risk and final review | Opus high when absent or null |
| Standalone `review` | `synthesizer` | `null`: the first member |
| Standalone `review` and Ralph v2/v3 | `threshold` (every question) | 10 |
| `architecture` | `authors` (exactly two) | Claude Opus 5.5, high, and GPT-6.3 Astra, medium |
| `architecture` | `judge` | GPT-6.3 Astra, medium |

An explicit `members` input replaces the standalone roster. Each council
needs at least two providers. Ralph v4 configures ordinary batches separately.
To shift more work to Gemini later, copy the Astra and Neon entries from
`review.members` into `ralph.taskMembers` and copy that same Neon object into
both `ralph.taskSynthesizer` and `ralph.compliance`. Keep `ralph.dispatcher`,
`review.members` and `review.synthesizer` unchanged to retain Opus for planning,
high-risk synthesis and final synthesis.

Each run reads `models.json` once, in its `models` step, so edits apply to the
next run without a restart and a resumed run keeps the models it started with.
The defaults are explicit because the server default may be a provider without
plan mode, such as Pi.

### `ralph`: the ralph loop

New runs use **Ralph v4**. Existing v2 and v3 journals continue on their
original versions.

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
  branch history. It replans the remaining work and keeps completed tasks.
  For a paused run use `t3 workflow resume <run>` to continue its journal.

#### How v4 works

1. The planner maps spec obligations to tasks, dependencies, observable
   results and gates. It identifies components, high-risk tasks and acceptance
   commands that can run early. Ralph checks the map and selects ready tasks
   in backlog order. A blocked task, exhausted repairs or a final gap
   can bring the planner back.
2. A worker implements one task. Ralph runs its gates and commits passing
   work. It groups up to three tasks in one component, closing the batch at
   about 500 changed lines. High-risk tasks get a separate review.
3. At a batch boundary Ralph runs applicable acceptance commands and the
   council reviews the committed range. Scores are diagnostic. Nits alone
   require neither synthesis nor repair. One worker handles the batch's
   accepted findings together. Ralph reruns the affected gates and gives
   the council the repair diff to check.
4. At the end Ralph runs all acceptance commands, then reviews branch
   integration and checks spec compliance independently in parallel.
   The first final council reviews the entire branch diff. After repairs,
   including those assigned by a replan, it checks the delta from the last
   completed final review, affected callers and integration risks. It can
   inspect the full range as needed. Retries retain the original range.
   Journal replay restores the range. A fresh run starts with the full diff.
   Acceptance and compliance still cover the entire spec at each closure.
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
   those deviations remain, choose `replan` to fix them, `accept` with a reason
   for this commit, or `stop`. Accepted gaps stay visible in the final report.
   Older free-text follow-ups alone cannot authorize an exception.
   Include explicit checks for
   ignored deliverables in the acceptance commands. Git diffs omit those
   files and v4 takes no ignored-file snapshots.

The default worker uses medium effort for implementation and the first
council repair, then high for the second. Gate retries keep the current
effort. An explicit worker or `ralph.adaptiveWorker: false` keeps effort
fixed. Defaults are `maxAttempts: 3` per task, `maxRepairs: 2` per batch and
a growing cycle budget of two per task plus three unless `maxCycles` is
set. With `review: false`, acceptance and compliance still run.
Pass `thread` to receive batch updates, questions and the final result.
See the [Ralph skill](skills/ralph/SKILL.md) for inputs and decisions.

<details>
<summary>Ralph v2 and v3 runs</summary>

In v3 the dispatcher ties each task to its source and describes what the user
or caller should observe, including relevant limits, guarantees and checks.
Workers and reviewers read older tasks with the spec, exclusions and relevant
human notes. The worker updates `work` with a reference, observed result and
pending checks for each criterion. Reviewers verify those claims independently.
T3 reports gate results separately.

Each cycle:

1. A dispatcher reads the spec, the backlog and the code, and writes its answer
   to `.ralph/<spec-id>.dispatch.json` in the run's worktree: edits to the
   backlog (`add`, `split`, `obsolete`, `update`), the project's acceptance
   commands, a guide that every worker and review gets with its task, and the
   one task to do next. It may write nothing else; the workflow validates the
   answer against its schema and rejects it, and reverts the checkout, if
   anything else changed. A rejected answer goes back to the same dispatcher
   once. Applied answers are kept as `.ralph/<spec-id>.dispatch-<cycle>.json`;
   an answer a stopped run never applied is offered to the next dispatcher as a
   draft.
2. A worker implements it in the run's worktree, for up to `maxAttempts`
   attempts in the same thread.
3. The workflow runs the task's metric and gates itself, and checks that the
   gates did not change any file.
4. When the gates pass, the council (the same round as the `review` workflow)
   reviews the uncommitted change for completeness against the task's expected
   result, correctness, and scope: work the task did not ask for, or that the
   spec excludes, is a finding to remove. Besides the diff, the reviewers get the
   files git ignores that changed since the dispatcher's answer, because a task
   can keep its output out of git (records, measurements). Large sets are grouped
   by folder; `.ralph/` and CodeGraph's `.codegraph/` index are left out. When
   the worktree has a CodeGraph index, every brief tells the agent to search
   with it first.
   - `admit`: the workflow commits the task.
   - `contested` (nothing to fix, but a score below 10 without a finding that
     held up): it commits too, and records the dissent in the task's history.
   - `revise`: the worker fixes the admitted findings in its thread, then the
     gates and a new round with the earlier rounds as context run again. After
     `maxRepairs` repairs (5) the task goes back to the dispatcher, pending,
     with the findings. In v3 the next ready attempt can show just the verified
     changes since the round that requested the repair, even after intervening
     attempts or failed gates. Both reviewers still check admitted fixes and
     can flag major or blocking defects anywhere. An empty patch grants no
     approval. A new selection and the final branch review always start full.
   - `conflict` (the task cannot be done as defined, for example its goal
     needs something the spec excludes): no repair; the task goes back to the
     dispatcher with the reason.
   - `incomplete` (a member or synthesis failed, or the checkout
     changed): v3 can recover once per task cycle when the only failures
     were council members or synthesis hitting the T3 one-hour deadline.
     Ralph checks the checkout, including ignored files outside declared caches,
     reruns gates and starts a full review without a worker call, repair or
     effort change. If it cannot verify the checkout, checks fail or the
     review remains incomplete, a person chooses whether to retry, commit anyway,
     discard the attempt or stop. In v3 a retry reviews the full change.
     V3 checks tracked changes and untracked file names, types, executable
     bits and contents from passing gates through preparation, review and
     commit, including on resume. If preparation detects a change, Ralph withholds
     review material and reports whether the checkout changed after gates
     or during preparation. A change before commit makes the review incomplete
     even after a person admits the result and the gates pass again. If the optional
     snapshot fails or exceeds 60 seconds, the council still reviews the
     full change. Ignored file lists are hints, even with an empty diff.
     The incomplete round provides hints only. Reviewers can raise them
     again, and only a valid round can record a follow-up. Earlier valid
     decisions still apply unless new evidence or a change warrants reopening them.

   A finding the synthesis discards because it is real but outside the change
   (already on the base, or other work) becomes a follow-up in the backlog. The
   dispatcher adds a task for it when the spec covers it, the reviews are told
   not to raise it again, and the run reports the rest at the end.
5. A task that does not end committed has its uncommitted work discarded.
   Three attempts without improvement count as a stall; a second stall on the
   same task, or a blocked worker, asks a person (in **Needs you**) whether to
   give the dispatcher a note or stop.

When nothing is pending, the dispatcher selects nothing and the cycle is the
final phase, on the committed branch:

1. The backlog's acceptance commands (the whole suite, type check, lint).
2. A council review of the whole branch against the spec. From the second
   final phase on, members and synthesis get the earlier final reviews and the
   tasks committed since, so a claim one discarded stays discarded unless new
   evidence comes.
3. A compliance agent derives every obligation of the spec and gives each one
   evidence, or marks it as a gap. V3 supplies the checked HEAD and up to
   12,000 characters of acceptance results including exact commands, working
   directories, exit codes, durations and bounded output tails. Compliance
   should cite matching checks and report inconclusive verification as blocked.
   When the ignored-file snapshot is unavailable or changes before compliance,
   the agent verifies independently. If the snapshot changes while the agent
   uses the results, Ralph requires a decision. A changed HEAD or Git-visible
   edit prevents manual acceptance.

V3 retries a final council deadline once with fresh acceptance checks and
a full branch review when the checkout still matches. A technical acceptance
failure alone (timeout, execution error or shell exit 126/127) goes to the human decision below.
A person can use `replan` if the branch may have caused the timeout or
execution error, for example by removing a required working directory.
When another command fails an assertion, only actual failures become gaps.
A retry checks the ignored files before running gates and uses a fresh snapshot
afterward so gates can regenerate ignored reports.
Reviewers and compliance receive instructions to check space before heavy
builds, avoid temporary volumes and provider scratchpads for builds, and clean
their own private build directories with shell traps. A forced kill or power
loss can leave files behind. Ralph never sweeps shared temporary directories.

If all three pass, the run ends `complete`. Failed acceptance commands, the
review's admitted findings and compliance gaps go back to the dispatcher, which
must add tasks for them before anything else. If the review or compliance
cannot finish, a person chooses: run the final phase again, finish anyway, or
stop.

The run also ends when it runs out of cycles (`partial`), or when a person stops
it. Unless `maxCycles` fixes the limit, a run gets 2 cycles per task in the
backlog plus 3, recounted every cycle, so the limit grows as the dispatcher adds
tasks.
Its result includes the council table of each reviewed task and the final
phase's review and compliance, for the PR description.

- `.ralph/notes.md` in that worktree, also out of git, is what the agents
  learned about the repository: workers and the dispatcher read it, workers add
  rules, procedures and host facts (after a repair, the rule behind the
  finding), and the dispatcher compacts it. Later cycles and runs in that
  worktree start with it.
- When the spec keeps task output out of git, the dispatcher sets `records`:
  patterns for those files (`*`, `?`, `**`). Before each task the workflow
  saves them (each up to 10 MB) in `.ralph/<spec-id>.records/`; when a cycle's
  work is discarded it puts them back, removing the ones the cycle added.
- With `thread` (the starting thread's `T3CODE_THREAD_ID`), the run sends that
  thread the task it picks, each attempt's gates, each review round, each
  cycle's result, each question it asks and its end, as JSON. Each message is a
  turn of the thread's agent, which shows the user what matters; T3 has no way
  to post into a thread without one. A message goes out while the next agent
  works; one that waits more than 10 minutes behind another turn is dropped.
- Reviewed v3 runs with the default Astra worker start each selected task at
  low effort. The first council repair switches the same thread to medium,
  the second to high. Further repairs stay high. Retries after a gate failure
  keep the current setting. T3 journals each switch and checks the returned
  model and effort before dispatch. If configuration fails, correct the CLI
  installation and resume the paused step. The server uses `T3CODE_CLI_PATH`
  or `~/.t3/bin/t3`. A switch may lose a cache hit on the first request.
  To use fixed effort, pass an explicit worker or set `ralph.adaptiveWorker`
  to false in models.json. V2, unreviewed runs and older model snapshots
  retain their fixed selections.
- Only the person launching a v3 run may supply `reviewCachePaths`, an optional
  array of checkout-relative strings naming ignored build or test caches outside
  the requested output. Ralph records the list for that run only. It never
  infers or inherits paths. Without a list (or with `[]`), changes to ignored
  content outside internal directories force a full repair review. A cache
  validated at both rounds can change without forcing one. The council sees
  the effective exclusions and still gets ignored-file hints. Git-visible files
  and records stay covered. Changed scope, different exclusions or unverifiable
  comparisons fall back to full review.
- V3 task reviews allow 120,000 characters per message, including criteria and
  history. If the incremental message is too long, both members get full review.
  Ralph can replace the full diff with a labelled summary and checkout commands.
  If Git cannot list untracked files or summarize the diff, reviewers get a
  notice to inspect the checkout directly.
  An oversized synthesis keeps the reports and replaces the patch with
  checkout instructions. Either message can then travel by file reference.
  Task reviews keep pending tasks and direct dependencies in the brief.
  When shorter, they point to the backlog for unrelated completed work.
- Optional: `maxCycles` (a fixed limit; default 2 per task plus 3), `maxAttempts`
  (3), `review` (true; false skips the council, not acceptance or compliance),
  `maxRepairs` (5), and `dispatcher` / `worker` / `compliance` as
  `{ "instanceId": "...", "model": "...", "options": [{ "id": "reasoningEffort", "value": "high" }] }`.
  See [Models](#models).

</details>

#### Compare exported Ralph journals

Use only authorized local exports. From the repository root, pass one JSON
file per run, keeping the original entry order. Each file has numeric
`version` (2, 3 or 4), a unique string `runId` and an `entries` array of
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

V4 reports role usage and batch totals for committed tasks, review rounds
and completed repairs. Its task-cycle metrics are empty because v4 reviews
batches. Use the following task-level comparisons only for v2 and v3.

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

#### Compare synthetic repairs

From the repository root, run the paired v2 and v3 examples alongside the
incomplete-journal checks. These use temporary repositories and scripted agents.

```sh
node --test workflow/test/measure.test.ts workflow/test/measure-synthetic.test.ts
```

Match JSON diagnostics by `control`. The negative balance is a major defect
outside the repair delta. A wrong total in an ignored report and a changed
binary attachment each force full review in v3. Each pair repeats one included
finding and deliberately discards the missing currency. `missed` counts seeded
defects absent from the included findings of the repair review.

Compare `sentBytes` with `accumulatedBytes` from replaying the same preparation
without a prior capture. `messageBytes` lists UTF-8 sizes for member 1, member 2
and synthesis, in order. `prepareMs` times harness resumption through the repair
prepare step. `bytesWritten` counts new Git object bytes retained during that
step, excluding temporary writes. `journalBytes` measures the serialized harness
journal through the repair check. These controls test delivery and counting.
They cannot estimate real reviewer accuracy or predict time savings.

### `review`: council review

The council skill (below) as a workflow, for automated use: members from at
least two providers (see [Models](#models))
review the same target in parallel, in plan mode, without seeing each other.
Each scores three questions out of 10 (completeness, correctness, scope against
the brief) and returns findings; a score below 10 needs a finding. If there are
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
  in charge of the rounds. Ralph v4 reviews committed batches.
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
  memo or a clear request. The [execute skill](skills/execute/SKILL.md) coordinates
  independent edits in this checkout, gives each worker the same implementation
  and verification guidance, runs project gates and leaves an uncommitted diff.
- For long, unattended work, `plan` can reuse the current memo to write the spec.
  Start `ralph` when ready. It records progress across sessions.

`pre-pr` comes after: it pins the branch's base, cleans the diff (Ponytail,
`verify-behavior`), runs the project's gates (`GATES.md`, which `gates`
writes), gets a `council` review of the final diff, and reports
`READY_TO_PUSH`, `READY_WITH_CAVEAT` or `BLOCKED`. It never commits or pushes.

For direct coding, `lean-implementation` favors the simplest complete change,
temporary checks for equivalent variations and permanent tests for distinct
risks or explicit requirements. Ralph v3 includes this guidance in its worker
and review prompts even when the skill is unavailable.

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
