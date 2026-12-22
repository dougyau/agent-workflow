// The ralph loop's backlog: pure functions over plain JSON, plus load/save.
// Ported from Pitako's /execute (skills/execute/loop.ts). The workflow body calls
// the pure parts between steps, so they must stay deterministic: no clock, no
// randomness, no I/O.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { patternsProblems } from "./records.ts";

export interface Gate {
  readonly id: string;
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly resources?: readonly string[];
  readonly reusable?: boolean;
}

/** A command whose last stdout line is a number; the task aims for `target`. */
export interface Metric {
  readonly command: string;
  readonly unit: string;
  readonly target: number;
}

export interface NewTask {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly expectedResult: string;
  readonly specRefs: ReadonlyArray<string>;
  readonly dependsOn: ReadonlyArray<string>;
  readonly gates: ReadonlyArray<Gate>;
  readonly metric: Metric | null;
}

export type Status = "pending" | "done" | "obsolete";

export interface Sample {
  readonly value: number | null;
  readonly gatesPassed: number;
  readonly gatesTotal: number;
  readonly mutated: boolean;
}

export interface Task extends NewTask {
  readonly status: Status;
  readonly origin: "spec" | "dispatcher" | "human";
  readonly parent: string | null;
  readonly remaining: string;
  readonly progress: {
    readonly nonImproving: number;
    readonly best: number | null;
    readonly last5: ReadonlyArray<Sample>;
    readonly stalls: number;
  };
  readonly history: ReadonlyArray<{
    readonly cycle: number;
    readonly event: string;
    readonly reason: string;
    readonly definition?: string;
  }>;
  readonly commit?: string;
  /** Council scores per review round, for the PR description. */
  readonly reviews?: ReadonlyArray<ReadonlyArray<ReviewScore>>;
}

export interface ReviewScore {
  readonly member: string;
  readonly scores: { readonly completeness: number; readonly correctness: number; readonly scope: number; readonly simplicity?: number } | null;
}

export interface Backlog {
  readonly checkpoint?: string;
  readonly plan?: import("./planner.ts").Plan;
  readonly version: 1;
  readonly specId: string;
  readonly specDigest: string;
  readonly tasks: ReadonlyArray<Task>;
  /** Facts that change how a task is done (Pitako's FINDING). Newest last. */
  readonly findings: ReadonlyArray<string>;
  /** Current repository state per task (Pitako's HANDOFF). */
  readonly handoffs: Readonly<Record<string, string>>;
  /** Answers people gave to the loop's questions (Pitako's HUMAN). */
  readonly human: ReadonlyArray<string>;
  /** The commit the first run started from; every run's final review compares the branch with it. */
  readonly base?: string;
  /**
   * The project's complete verification (whole test suite, type check, lint), set by the
   * dispatcher. The final phase runs it on the finished branch.
   */
  readonly acceptance?: ReadonlyArray<Gate>;
  /** What the last final phase found missing. The next selection must add tasks for it. */
  readonly finalGaps?: ReadonlyArray<string>;
  /** Instructions for every task, set by the dispatcher; workers and reviews get them with each task. */
  readonly guide?: string;
  /** Patterns of the files out of git that tasks write, set by the dispatcher; see records.ts. */
  readonly records?: ReadonlyArray<string>;
  /**
   * Real defects a review found outside the change it reviewed. The dispatcher adds tasks for the
   * ones the spec covers; the run reports the rest to a person.
   */
  readonly followUps?: ReadonlyArray<string>;
  /** Review history, never an exemption from a spec obligation. */
  readonly discardedFindings?: readonly {
    head: string; claim: string; file?: string; evidence: string; classification: string; reason: string;
  }[];
  /** Only confirmed, scoped minors deferred by synthesis on this spec. */
  readonly deferredMinors?: readonly { head: string; requirement: string; issue: string; reason: string }[];
}

export type Change =
  | { readonly kind: "add"; readonly task: NewTask; readonly reason: string }
  | { readonly kind: "split"; readonly id: string; readonly tasks: ReadonlyArray<NewTask>; readonly reason: string }
  | { readonly kind: "obsolete"; readonly id: string; readonly reason: string }
  | {
      readonly kind: "update";
      readonly id: string;
      readonly patch: Partial<Omit<NewTask, "id" | "title">> & { readonly title?: string };
      readonly reason: string;
    };

export interface Selection {
  readonly select: string | null;
  readonly changes: ReadonlyArray<Change>;
  /** Replaces the backlog's acceptance commands; null keeps them. */
  readonly acceptance: ReadonlyArray<Gate> | null;
  /** Replaces the backlog's guide; null keeps it. */
  readonly guide: string | null;
  /** Replaces the backlog's record patterns; null or absent keeps them. */
  readonly records?: ReadonlyArray<string> | null;
  readonly reason: string;
}

export interface WorkerResult {
  readonly work: string;
  readonly status: "complete" | "continue" | "gaps" | "blocked" | "escalate";
  readonly remaining: ReadonlyArray<string>;
  readonly technicalBlock?: boolean;
  readonly findings?: ReadonlyArray<string>;
  readonly handoff?: string;
  readonly commitMessage?: string;
}

/** The worker's message for the task's commit, or the task's title when it wrote none. */
export const commitMessage = (task: Pick<Task, "title">, result: Pick<WorkerResult, "commitMessage"> | undefined) =>
  result?.commitMessage?.trim().slice(0, 4_000) || task.title;

export interface GateRun {
  readonly cpuMs?: number;
  readonly waitMs?: number;
  readonly reused?: boolean;
  readonly id: string;
  readonly status: "pass" | "fail" | "timeout" | "error";
  readonly exit: number | null;
  readonly ms: number;
  readonly tail: string;
}

export interface GateReport {
  readonly ran: boolean;
  readonly metric: { readonly value: number | null; readonly timedOut: boolean; readonly tail: string } | null;
  readonly gates: ReadonlyArray<GateRun>;
  readonly mutated: boolean;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_FINDINGS = 20;
const MAX_TEXT = 2048;
const MAX_HISTORY = 8;
export const MAX_GUIDE = 16_000;
export const MAX_TITLE = 80;
/** Without a fixed maxCycles, a run gets this many cycles per task in the backlog, plus the extra. */
export const CYCLES_PER_TASK = 2;
export const EXTRA_CYCLES = 3;

/**
 * How many cycles a run may use: room for one retry per task, plus the final phase and the gaps it
 * finds. It grows as the dispatcher adds tasks; an empty backlog leaves room to build it.
 */
export const cycleBudget = (backlog: Backlog) => CYCLES_PER_TASK * backlog.tasks.length + EXTRA_CYCLES;
export const STALL_AFTER = 3;
export const DECIDE_AFTER_STALLS = 2;

const clip = (text: string, max = MAX_TEXT) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** What a stalled task must change before it can be selected again. */
export const definitionOf = (task: NewTask) =>
  digest(
    JSON.stringify({
      goal: task.goal,
      expectedResult: task.expectedResult,
      gates: task.gates,
      metric: task.metric,
      dependsOn: task.dependsOn,
    }),
  );

export const empty = (specId: string, specDigest: string): Backlog => ({
  version: 1,
  specId,
  specDigest,
  tasks: [],
  findings: [],
  handoffs: {},
  human: [],
});

export const find = (backlog: Backlog, id: string) => backlog.tasks.find((task) => task.id === id);

const withTask = (backlog: Backlog, id: string, edit: (task: Task) => Task): Backlog => ({
  ...backlog,
  tasks: backlog.tasks.map((task) => (task.id === id ? edit(task) : task)),
});

const withHistory = (task: Task, entry: Task["history"][number]): Task => ({
  ...task,
  history: [...task.history, { ...entry, reason: clip(entry.reason, 512) }].slice(-MAX_HISTORY),
});

const fresh = (task: NewTask, origin: Task["origin"], parent: string | null): Task => ({
  ...task,
  status: "pending",
  origin,
  parent,
  remaining: "",
  progress: { nonImproving: 0, best: null, last5: [], stalls: 0 },
  history: [],
});

const gatesProblems = (owner: string, gates: ReadonlyArray<Gate>): string[] => {
  if (gates.length === 0) return [`${owner} needs at least one gate`];
  const found: string[] = [];
  if (new Set(gates.map((gate) => gate.id)).size !== gates.length) found.push(`${owner} repeats a gate id`);
  if (gates.some((gate) => !gate.command.trim())) found.push(`${owner} has a gate without a command`);
  for (const gate of gates) {
    // An answer of the wrong shape is checked too, and may hold null here.
    if (gate.cwd != null && (isAbsolute(gate.cwd) || normalize(gate.cwd).split(/[\\/]/)[0] === "..")) {
      found.push(`${owner}: gate ${gate.id} cwd must be a folder inside the checkout, relative to its root`);
    }
  }
  return found;
};

const newProblems = (task: NewTask, taken: Set<string>): string[] => [
  ...(ID.test(task.id) ? [] : [`task id "${task.id}" must match ${ID}`]),
  ...(taken.has(task.id) ? [`task id "${task.id}" already exists (ids are never reused)`] : []),
  ...(!task.title || task.title.length > MAX_TITLE ? [`task "${task.id}" needs a title of at most ${MAX_TITLE} characters`] : []),
  ...gatesProblems(`task "${task.id}"`, task.gates),
  ...(task.dependsOn.includes(task.id) ? [`task "${task.id}" depends on itself`] : []),
];

/**
 * Validate the dispatcher's output and apply it. Mirrors Pitako's `apply` + `selectTask`.
 * Adds every problem to `problems`, so one correction can fix them all; the backlog it returns is
 * usable only when there are none.
 */
export const applySelection = (
  backlog: Backlog,
  selection: Selection,
  specDigest: string,
  cycle: number,
  problems: string[],
  autoSelect = false,
): Backlog => {
  if (!selection.reason?.trim()) problems.push("selection needs a reason");
  if (backlog.specDigest !== specDigest && backlog.tasks.length > 0 && selection.changes.length === 0) {
    problems.push("the spec changed since the backlog was written; return at least one change");
  }
  const gaps = backlog.finalGaps ?? [];
  if (gaps.length > 0 && !selection.changes.some((change) => change.kind === "add")) {
    problems.push("the final phase found gaps; add at least one task that closes them");
  }
  let next: Backlog = { ...backlog, specDigest, ...(gaps.length > 0 ? { finalGaps: [] } : {}) };
  if (backlog.specDigest !== specDigest && backlog.deferredMinors) next = { ...next, deferredMinors: [] };
  if (backlog.specDigest !== specDigest && backlog.discardedFindings) next = { ...next, discardedFindings: [] };
  if (selection.guide != null) {
    if (selection.guide.length > MAX_GUIDE) {
      problems.push(`guide is ${selection.guide.length} characters; keep it to at most ${MAX_GUIDE}`);
    }
    next = { ...next, guide: selection.guide };
  }
  if (selection.records != null) {
    problems.push(...patternsProblems(selection.records));
    next = { ...next, records: selection.records };
  }
  if (selection.acceptance != null) {
    problems.push(...gatesProblems("acceptance", selection.acceptance));
    next = { ...next, acceptance: selection.acceptance };
  }
  const taken = new Set(backlog.tasks.map((task) => task.id));
  // A task with problems still joins the backlog, so that nothing else is reported as missing it.
  const added = (task: NewTask, parent: string | null): Task[] => {
    problems.push(...newProblems(task, taken));
    if (taken.has(task.id)) return [];
    taken.add(task.id);
    return [fresh(task, "dispatcher", parent)];
  };
  for (const change of selection.changes) {
    if (!change.reason?.trim()) problems.push(`a ${change.kind} change needs a reason`);
    if (change.kind === "add") {
      next = { ...next, tasks: [...next.tasks, ...added(change.task, null)] };
      continue;
    }
    const target = find(next, change.id);
    if (target?.status !== "pending") {
      problems.push(target ? `${change.kind}: task "${change.id}" is ${target.status}` : `${change.kind}: no task "${change.id}"`);
      continue;
    }
    if (change.kind === "obsolete") {
      next = withTask(next, change.id, (task) =>
        withHistory({ ...task, status: "obsolete" }, { cycle, event: "obsolete", reason: change.reason }),
      );
    } else if (change.kind === "split") {
      if (change.tasks.length === 0) problems.push(`split: "${change.id}" needs at least one task`);
      const children = change.tasks.flatMap((child) => added(child, change.id));
      next = withTask(next, change.id, (task) =>
        withHistory({ ...task, status: "obsolete" }, { cycle, event: "split", reason: change.reason }),
      );
      next = { ...next, tasks: [...next.tasks, ...children] };
    } else {
      const patched: Task = { ...target, ...change.patch };
      problems.push(...gatesProblems(`update: "${change.id}"`, patched.gates));
      if (patched.title.length > MAX_TITLE) problems.push(`update: "${change.id}" title is over ${MAX_TITLE} characters`);
      const redefined = definitionOf(patched) !== definitionOf(target);
      next = withTask(next, change.id, () =>
        withHistory(
          redefined
            ? { ...patched, progress: { ...patched.progress, nonImproving: 0, best: null, last5: [] } }
            : patched,
          { cycle, event: "update", reason: change.reason },
        ),
      );
    }
  }
  for (const task of next.tasks) {
    for (const missing of task.dependsOn.filter((dep) => !taken.has(dep))) {
      problems.push(`task "${task.id}" depends on unknown task "${missing}"`);
    }
  }

  if (autoSelect) return next;
  const open = next.tasks.filter((task) => task.status === "pending");
  if (selection.select === null) {
    if (open.length > 0) {
      problems.push(`select is null but ${open.map((task) => task.id).join(", ")} are still pending`);
    }
    if ((next.acceptance ?? []).length === 0) {
      problems.push("select is null but the backlog has no acceptance commands for the final phase; set acceptance");
    }
    return next;
  }
  const chosen = find(next, selection.select);
  if (chosen?.status !== "pending") {
    problems.push(`select: "${selection.select}" is not a pending task`);
    return next;
  }
  const blockedBy = chosen.dependsOn.filter((dep) => find(next, dep)?.status !== "done");
  if (blockedBy.length > 0) problems.push(`select: "${chosen.id}" waits on ${blockedBy.join(", ")}`);
  const lastStall = [...chosen.history].reverse().find((entry) => entry.event === "stall");
  if (lastStall && lastStall.definition === definitionOf(chosen)) {
    problems.push(`select: "${chosen.id}" stalled and was re-selected without changing its definition`);
  }
  return next;
};

export interface Settled {
  readonly backlog: Backlog;
  /** The worker said complete and every gate passed without changing files: ready to review and commit. */
  readonly ready: boolean;
  readonly stalled: boolean;
  /** What failed, for the next attempt's brief. */
  readonly diagnosis: string;
}

/** Fold one worker attempt and its gates into the backlog. Mirrors Pitako's `updateProgress`. */
export const recordAttempt = (
  backlog: Backlog,
  id: string,
  result: WorkerResult,
  report: GateReport,
): Settled => {
  const task = find(backlog, id)!;
  const passed = report.gates.filter((gate) => gate.status === "pass").length;
  const value = task.metric
    ? (report.metric?.value ?? null)
    : report.ran
      ? passed / Math.max(1, report.gates.length)
      : null;
  const objective = task.metric?.target ?? 1;
  const timedOut = report.gates.some((gate) => gate.status === "timeout") || report.metric?.timedOut === true;
  const best = task.progress.best;
  const improved =
    !report.mutated &&
    !timedOut &&
    value !== null &&
    (best === null || Math.abs(value - objective) < Math.abs(best - objective));
  const ready =
    result.status === "complete" && report.ran && !report.mutated && passed === task.gates.length;
  // A ready attempt is at the objective, so it is progress too: repairs after a review are ready
  // attempts that cannot beat the best, and must not count toward a stall.
  const nonImproving = improved || ready ? 0 : task.progress.nonImproving + 1;
  const sample: Sample = { value, gatesPassed: passed, gatesTotal: report.gates.length, mutated: report.mutated };

  const findings = [...backlog.findings, ...(result.findings ?? []).map((text) => clip(text))].slice(-MAX_FINDINGS);
  const handoffs = result.handoff ? { ...backlog.handoffs, [id]: clip(result.handoff) } : backlog.handoffs;
  const next: Backlog = withTask({ ...backlog, findings, handoffs }, id, (current) => ({
    ...current,
    remaining: clip(result.remaining.join("\n"), 1024),
    progress: {
      ...current.progress,
      nonImproving,
      best: improved ? value : best,
      last5: [...current.progress.last5, sample].slice(-5),
    },
  }));

  const failures = report.gates
    .filter((gate) => gate.status !== "pass")
    .map((gate) => `gate ${gate.id}: ${gate.status} (exit ${gate.exit})\n${gate.tail}`);
  if (report.mutated) failures.unshift("the gates changed files in the checkout; gates must not write tracked or untracked files");
  if (task.metric && report.metric) {
    failures.push(`metric: ${report.metric.value ?? "no number"} ${task.metric.unit} (target ${task.metric.target})`);
  }
  if (result.status === "complete" && !report.ran) failures.push("gates did not run");
  return {
    backlog: next,
    ready,
    stalled: !ready && nonImproving >= STALL_AFTER,
    diagnosis: clip(failures.join("\n\n"), 4096),
  };
};

/**
 * stall: no progress for STALL_AFTER attempts. gaps: the worker could not go on. blocked: it needs a
 * person. failed: an agent or the review failed. rejected: the review still found defects after the
 * repairs. conflict: the review found the task cannot be done as defined.
 */
export type CycleEnd = "stall" | "gaps" | "blocked" | "failed" | "rejected" | "conflict";

/**
 * Record how a cycle that did not finish its task ended. Its work is discarded, so the next cycle's
 * attempts start from no progress.
 */
export const endCycle = (backlog: Backlog, id: string, cycle: number, end: CycleEnd, reason: string): Backlog =>
  withTask(backlog, id, (task) => {
    const progress = { ...task.progress, nonImproving: 0, best: null };
    return end === "stall"
      ? withHistory(
          { ...task, progress: { ...progress, stalls: task.progress.stalls + 1 } },
          { cycle, event: "stall", reason, definition: definitionOf(task) },
        )
      : withHistory({ ...task, progress }, { cycle, event: end, reason });
  });

/** The task is done: its work is committed as `sha`, after the review rounds in `reviews`. */
export const markCommitted = (
  backlog: Backlog,
  id: string,
  cycle: number,
  sha: string,
  reviews: Task["reviews"] = [],
): Backlog =>
  withTask(backlog, id, (task) =>
    withHistory(
      { ...task, status: "done", commit: sha, ...(reviews.length > 0 ? { reviews } : {}) },
      { cycle, event: "done", reason: sha },
    ),
  );

/** Keep what a review found for later work; one already kept is not added again. */
export const addFollowUps = (backlog: Backlog, texts: ReadonlyArray<string>): Backlog => {
  const known = backlog.followUps ?? [];
  const added = texts.map((text) => clip(text)).filter((text, index, all) => !known.includes(text) && all.indexOf(text) === index);
  return added.length === 0 ? backlog : { ...backlog, followUps: [...known, ...added] };
};

/** What a final phase found missing; the next selection must add tasks for it. */
export const recordFinalGaps = (backlog: Backlog, gaps: ReadonlyArray<string>): Backlog => ({
  ...backlog,
  finalGaps: gaps.map((gap) => clip(gap)),
});

// Human notes carry rulings the planner must follow word for word, so they are never clipped.
export const addHuman = (backlog: Backlog, note: string): Backlog => ({
  ...backlog,
  human: [...backlog.human, note],
});

const HUMAN_INLINE = 4_096;
// Headers as recordAttempt and acceptance write them; gate ids may contain spaces.
const GATE_HEADER = /^(?:(?:gate|Acceptance) .+?: \S+ \(exit [^)]*\)|metric: .*|gates did not run)/;

/** Gate output bounded for a human note, keeping every failed gate's header so an answer can still name it. */
export const boundGateOutput = (text: string, max = 500) => {
  if (text.length <= max) return text;
  const kept = clip(text, max);
  const headers = text.split("\n").map((line) => line.match(GATE_HEADER)?.[0])
    .filter((header): header is string => !!header && !kept.includes(header)).map((header) => clip(header, 200));
  return [kept, ...new Set(headers)].join("\n");
};

/** Human notes for a brief: inline while short, otherwise a pointer so every prompt does not repeat them. */
export const humanNotes = (backlog: Backlog): ReadonlyArray<string> =>
  backlog.human.join("\n").length <= HUMAN_INLINE ? backlog.human
    : [`Human notes are binding rulings. Read every entry of "human" in .ralph/${backlog.specId}.backlog.json and follow them.`];

/** Notes given when a run starts; a note the backlog already has is not added again. */
export const addNotes = (backlog: Backlog, notes: ReadonlyArray<string>): Backlog =>
  notes.reduce((next, note) => (next.human.includes(note) ? next : addHuman(next, note)), backlog);

export const summary = (backlog: Backlog) => ({
  done: backlog.tasks.filter((task) => task.status === "done").map((task) => task.id),
  pending: backlog.tasks.filter((task) => task.status === "pending").map((task) => task.id),
  obsolete: backlog.tasks.filter((task) => task.status === "obsolete").map((task) => task.id),
});

export const fileOf = (worktree: string, specId: string) => join(worktree, ".ralph", `${specId}.backlog.json`);

/** What the run's agents learned about the repository, kept across tasks, cycles and runs in this worktree. */
export const notesOf = (worktree: string) => join(worktree, ".ralph", "notes.md");

export async function checkpoint(worktree: string, head: string, backlog: Backlog, v7 = false) {
  const notes = await readFile(notesOf(worktree), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  return (v7 ? "v7:" : "") + digest(JSON.stringify([head, notes, { ...backlog, checkpoint: undefined }]));
}

export const load = async (worktree: string, specId: string, specDigest: string): Promise<Backlog> => {
  const file = fileOf(worktree, specId);
  if (!existsSync(file)) return empty(specId, specDigest);
  const parsed = JSON.parse(await readFile(file, "utf8")) as Backlog;
  if (parsed.version !== 1 || parsed.specId !== specId) throw new Error(`${file} is not a v1 backlog for ${specId}`);
  return parsed;
};

export const save = async (worktree: string, backlog: Backlog) => {
  const file = fileOf(worktree, backlog.specId);
  await mkdir(join(worktree, ".ralph"), { recursive: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify(backlog, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
};
