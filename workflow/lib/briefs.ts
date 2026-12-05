// Briefs for the ralph loop's agents. An agent sees only its brief and its checkout.
import type { Backlog, Task, WorkerResult } from "./backlog.ts";

const section = (heading: string, body: string) => (body.trim() ? `## ${heading}\n\n${body.trim()}\n\n` : "");

const list = (items: ReadonlyArray<string>) => items.map((item) => `- ${item}`).join("\n");

const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

export interface Context {
  readonly specId: string;
  readonly specText: string;
  readonly branch: string;
}

export const dispatcher = (context: Context, backlog: Backlog, rejection: string | undefined) => `\
You are the dispatcher of a ralph loop for spec "${context.specId}". Each cycle you choose ONE task;
a fresh worker implements it, and the workflow runs its gates and commits it if they pass.

You are read-only. Read the spec, the backlog and the code in this checkout (branch ${context.branch})
as much as you need, but do not edit files, run commands that write, commit, or delegate.

Return { select, changes, reason }:

- changes: edits to the backlog, applied in order before select.
  - { kind: "add", task, reason }: a new task. Ids are never reused.
  - { kind: "split", id, tasks, reason }: replace a pending task with smaller ones.
  - { kind: "obsolete", id, reason }: drop a pending task that is no longer needed.
  - { kind: "update", id, patch, reason }: change a pending task's title, goal, expectedResult,
    specRefs, dependsOn, gates or metric.
  Done and obsolete tasks cannot change.
- select: the id of one pending task whose dependsOn are all done. null only when no task is pending
  and the spec is fully covered by done tasks.
- reason: why this task now.

Rules for tasks:
- One task is one small unit a worker can finish and verify in one sitting. Order them with dependsOn.
- id: letters, digits, ".", "_" or "-". title: at most 80 characters.
- gates: at least one focused shell command, run with bash from the checkout root (or a relative
  cwd inside it); exit 0 is a pass. Gates must not write files. Not the whole suite unless the task
  needs it.
- metric (optional, else null): a command whose last stdout line is a number, and the target number.
  Use it when progress is gradual (failing tests left, type errors left).
- If the backlog is empty, build it from the spec with "add" changes.
- A task with a "stall" in its history can only be selected again if this same output updates its
  goal, expectedResult, gates, metric or dependsOn.
- Human notes outrank findings; findings outrank handoffs. The code outranks all of them.

${section("Previous output was rejected", rejection ? `Fix this and answer again:\n\n${rejection}` : "")}\
${section("Human notes", list(backlog.human))}\
${section("Findings", list(backlog.findings))}\
${section("Backlog", fenced(backlog.tasks))}\
${section(`Spec ${context.specId}`, context.specText)}`;

export const worker = (context: Context, backlog: Backlog, task: Task) => {
  const deps = task.dependsOn
    .map((id) => backlog.tasks.find((candidate) => candidate.id === id))
    .filter((dep): dep is Task => dep !== undefined)
    .map((dep) => `${dep.id}: ${dep.title}${dep.commit ? ` (commit ${dep.commit.slice(0, 12)})` : ""}`);
  return `\
Implement ONE task of spec "${context.specId}" in this checkout (branch ${context.branch}).

- Do only this task. Do not pick another one, and do not edit the backlog under .ralph/.
- Do not commit, switch branches or rewrite history. The workflow commits when the gates pass.
- When you think it is done, run what you need to be confident, but not the whole suite. The
  workflow then runs the task's gates itself.

Return { work, status, remaining, findings?, handoff? }:
- work: what you changed.
- status: "complete" (ready for the gates), "continue" (progress made, more to do),
  "gaps" (you cannot make further progress), or "blocked" (needs a human decision; say which in remaining).
- remaining: what is still left, one item per entry. Empty when complete.
- findings: only facts that change how this or another task should be done.
- handoff: the current state of the code for this task (files, seams, metric value), not a narrative.

${section("Task", fenced(task))}\
${section("Done dependencies", list(deps))}\
${section("Handoff from earlier attempts", backlog.handoffs[task.id] ?? "")}\
${section("Human notes", list(backlog.human))}\
${section("Findings", list(backlog.findings))}\
${section(`Spec ${context.specId}`, context.specText)}`;
};

export const retry = (attempt: number, previous: WorkerResult, diagnosis: string) => `\
Attempt ${attempt} on the same task. The workflow ran the checks after your last report
(status "${previous.status}") and the task is not done yet:

${diagnosis || "(no failure detail)"}

Continue the task. Return the same shape as before.`;
