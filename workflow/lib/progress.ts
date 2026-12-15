// Progress a ralph run sends to the thread that started it. Each event is a turn in that thread,
// with the event as JSON; the thread's agent shows the user what matters in it.
import type { Backlog } from "./backlog.ts";

const clip = (text: string, max = 600) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export interface RunInfo {
  readonly specId: string;
  readonly specPath: string;
  readonly branch: string;
  readonly worktree: string;
}

export interface Gate {
  readonly id: string;
  readonly status: string;
}

export interface MemberScores {
  readonly member: string;
  readonly scores: Record<string, number>;
}

export interface TaskOutcome {
  readonly id: string;
  readonly title: string;
  /** "done", or how the cycle ended: gaps, stall, blocked, failed, rejected, conflict. */
  readonly end: string;
  readonly attempts: number;
  readonly repairs: number;
  readonly commit?: string;
  readonly reason?: string;
  /** The gates of the last attempt. */
  readonly gates: ReadonlyArray<Gate>;
  /** Each review round: verdict and each member's scores. */
  readonly reviews: ReadonlyArray<{ readonly verdict: string; readonly scores: ReadonlyArray<MemberScores> }>;
}

export type Event =
  | { readonly kind: "batch"; readonly tasks: string[]; readonly head: string; readonly repairs: number; readonly review: string }
  /** The dispatcher picked a task; the worker starts on it. */
  | { readonly kind: "selected"; readonly task: { readonly id: string; readonly title: string; readonly gates: ReadonlyArray<string> } }
  /** An attempt's gates, and what the run does next: review, commit, retry, stall or end. */
  | {
      readonly kind: "gates";
      readonly task: string;
      readonly attempt: number;
      readonly gates: ReadonlyArray<Gate>;
      readonly metric: number | null;
      readonly next: string;
    }
  /** A council round on the task: its verdict, why, and each member's scores. */
  | {
      readonly kind: "review";
      readonly task: string;
      readonly round: number;
      readonly verdict: string;
      readonly reason: string;
      readonly scores: ReadonlyArray<MemberScores>;
    }
  | { readonly kind: "task"; readonly task: TaskOutcome }
  | { readonly kind: "dispatch-rejected"; readonly reason: string }
  | { readonly kind: "final-gaps"; readonly source: string; readonly gaps: ReadonlyArray<string> }
  | { readonly kind: "waiting"; readonly question: string; readonly title: string; readonly choices: ReadonlyArray<string> }
  | {
      readonly kind: "ended";
      /** complete, partial (cycles ran out) or stopped. */
      readonly outcome: string;
      readonly reason?: string;
      /** The final phase's review verdict and compliance counts, when it ran. */
      readonly final?: FinalSummary;
    };

export interface FinalSummary {
  readonly review: string | null;
  readonly compliance: { readonly verdict: string; readonly fulfilled: number; readonly gaps: number } | null;
  readonly acceptedBy?: string;
}

/** Where the backlog stands: done and obsolete ids, pending tasks in order, with titles. */
export const backlogState = (backlog: Backlog) => ({
  done: backlog.tasks.filter((task) => task.status === "done").map((task) => task.id),
  pending: backlog.tasks.filter((task) => task.status === "pending").map((task) => ({ id: task.id, title: task.title })),
  obsolete: backlog.tasks.filter((task) => task.status === "obsolete").map((task) => task.id),
});

/** The note a thread gets: the event and where the run stands, as JSON. */
export const note = (run: RunInfo, cycle: number, cycleLimit: number, event: Event, backlog: Backlog) => ({
  run,
  cycle,
  cycleLimit,
  event: clipEvent(event),
  backlog: backlogState(backlog),
  at: new Date().toISOString(),
});

const clipEvent = (event: Event): Event => {
  switch (event.kind) {
    case "task":
      return { ...event, task: { ...event.task, ...(event.task.reason ? { reason: clip(event.task.reason) } : {}) } };
    case "dispatch-rejected":
    case "review":
      return { ...event, reason: clip(event.reason) };
    case "final-gaps":
      return { ...event, gaps: event.gaps.slice(0, 10).map((gap) => clip(gap, 300)) };
    case "ended":
      return event.reason === undefined ? event : { ...event, reason: clip(event.reason, 1000) };
    default:
      return event;
  }
};

export const brief = (value: ReturnType<typeof note>) => `\
Progress of the ralph run you started for spec ${value.run.specId}. It is a progress report, not a
request to act on the run, which goes on without you.

Show the user what matters in it, briefly and in the language they use in this thread: what just
happened (for a task: its result, gates and review scores; for a failure: why), how far the backlog
is, and what comes next. A selected task, an attempt's gates or a review round needs a line or two. A compact table helps when there are scores or several tasks. If the run is
waiting for a person, say so and how to answer: under Needs you, or here, and you send the answer
with \`t3 workflow signal\` as the ralph skill says. You may read files to explain, but change nothing
and start nothing.

\`\`\`json
${JSON.stringify(value)}
\`\`\``;
