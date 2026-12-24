// Schemas of the ralph workflow: its payload, what its agents return, and its journal.
// `Schema` is a global the T3 server sets before it loads workflow files and their helpers.

export const Model = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Number, Schema.Boolean]) }),
    ),
  ),
});

const payloadFields = {
  /** Absolute path of the repository, registered as a T3 project. */
  repo: Schema.String,
  /** The spec: a Markdown file, absolute or relative to `repo`. Its name (without .md) is the spec id. */
  spec: Schema.String,
  /** Where the run's branch starts. Default HEAD of `repo`. Not with `worktree`. */
  base: Schema.optional(Schema.String),
  /**
   * An existing worktree of `repo` to run in, on the branch checked out there (the thread's own
   * worktree). Default: a new worktree on branch ralph/<spec-id>.
   */
  worktree: Schema.optional(Schema.String),
  /** A fixed limit of cycles for this run. Default: 2 per task in the backlog, plus 3, recounted each cycle. */
  maxCycles: Schema.optional(Schema.Number),
  /** Worker attempts per cycle on the selected task. */
  maxAttempts: Schema.optional(Schema.Number),
  dispatcher: Schema.optional(Model),
  worker: Schema.optional(Model),
  compliance: Schema.optional(Model),
  /** Enable council review. Defaults to true. */
  review: Schema.optional(Schema.Boolean),
  /** Council repair limit per batch. */
  maxRepairs: Schema.optional(Schema.Number),
  /** Notes for the dispatcher and workers, as if a person had answered them (host facts, rulings). */
  notes: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The thread that started the run (its T3CODE_THREAD_ID). It gets each cycle's result, each
   * question and the end as JSON.
   */
  thread: Schema.optional(Schema.String),
  /** Set false for notifications only. */
  supervise: Schema.optional(Schema.Boolean),
};

export const RalphPayload = Schema.Struct({
  ...payloadFields,
  providerPrompts: Schema.optional(Schema.Boolean),
});

export const Gate = Schema.Struct({
  id: Schema.String,
  command: Schema.String,
  cwd: Schema.optional(Schema.String),
  timeoutMs: Schema.optional(Schema.Number),
  resources: Schema.optional(Schema.Array(Schema.String)),
  reusable: Schema.optional(Schema.Boolean),
  inputs: Schema.optional(Schema.Array(Schema.String)),
});

export const Metric = Schema.Struct({ command: Schema.String, unit: Schema.String, target: Schema.Number });

export const NewTask = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  goal: Schema.String,
  expectedResult: Schema.String,
  specRefs: Schema.Array(Schema.String),
  dependsOn: Schema.Array(Schema.String),
  gates: Schema.Array(Gate),
  metric: Schema.NullOr(Metric),
});

export const Change = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("add"), task: NewTask, reason: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("split"), id: Schema.String, tasks: Schema.Array(NewTask), reason: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("obsolete"), id: Schema.String, reason: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("update"),
    id: Schema.String,
    patch: Schema.Struct({
      title: Schema.optional(Schema.String),
      goal: Schema.optional(Schema.String),
      expectedResult: Schema.optional(Schema.String),
      specRefs: Schema.optional(Schema.Array(Schema.String)),
      dependsOn: Schema.optional(Schema.Array(Schema.String)),
      gates: Schema.optional(Schema.Array(Gate)),
      metric: Schema.optional(Schema.NullOr(Metric)),
    }),
    reason: Schema.String,
  }),
]);

export const Selection = Schema.Struct({
  changes: Schema.Array(Change),
  acceptance: Schema.NullOr(Schema.Array(Gate)),
  guide: Schema.NullOr(Schema.String),
  records: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  reason: Schema.String,
});

/** What the dispatcher returns once its answer file is written. */
export const DispatchDone = Schema.Struct({ summary: Schema.String });

const workerFields = {
  work: Schema.String,
  status: Schema.Literals(["complete", "continue", "gaps", "blocked", "escalate"]),
  remaining: Schema.Array(Schema.String),
  technicalBlock: Schema.optional(Schema.Boolean),
  findings: Schema.optional(Schema.Array(Schema.String)),
  handoff: Schema.optional(Schema.String),
  commitMessage: Schema.optional(Schema.String),
};
export const WorkerResult = Schema.Struct(workerFields);
const requestFields = {
  ...workerFields,
  helpers: Schema.optional(Schema.Array(Schema.Struct({ goal: Schema.String, writes: Schema.Array(Schema.String) }))),
};
const Phase = Schema.Struct({ command: Schema.String, resources: Schema.Array(Schema.String) });
export const WorkerRequest = Schema.Struct({
  ...requestFields,
  probe: Schema.optional(Schema.Union([Phase, Schema.Struct({ phases: Schema.Array(Phase) })])),
});

export const SupervisorReply = Schema.Struct({
  independent: Schema.optional(Schema.Boolean),
  incident: Schema.String,
  decision: Schema.Literals(["retry", "replan", "human"]),
  reason: Schema.String,
  evidence: Schema.String,
});

export const Setup = Schema.Struct({
  // Old journals must replay their original questions without new agent turns.
  supervisorActions: Schema.optional(Schema.Boolean),
  recoveryWaits: Schema.optional(Schema.Boolean),
  adaptiveProbes: Schema.optional(Schema.Boolean),
  resourcePhases: Schema.optional(Schema.Boolean),
  scopedProbes: Schema.optional(Schema.Boolean),
  codegraph: Schema.optional(Schema.Boolean),
  poolId: Schema.String,
  commId: Schema.optional(Schema.String),
  supervised: Schema.optional(Schema.Boolean),
  repo: Schema.String,
  specId: Schema.String,
  specText: Schema.String,
  specDigest: Schema.String,
  worktree: Schema.String,
  branch: Schema.String,
  /** The commit the branch started from, for the final review of the whole branch. */
  baseSha: Schema.String,
  backlog: Schema.Json,
});

/** What the `models` step of review resolves (payload, models.json, defaults). */
export const ReviewSettings = Schema.Struct({
  members: Schema.Array(Model),
  synthesizer: Schema.NullOr(Model),
  threshold: Schema.Number,
});

/** What the `models` step of ralph resolves, including the council it reviews each task with. */
const modelFields = {
  dispatcher: Model,
  worker: Model,
  compliance: Model,
  review: ReviewSettings,
};
export const RalphModels = Schema.Struct({
  ...modelFields,
  adaptive: Schema.Boolean,
  taskFallback: Schema.optional(Model),
  final: ReviewSettings,
});

/** What the compliance agent returns: every obligation of the spec, and whether it is met. */
export const Compliance = Schema.Struct({
  obligations: Schema.Array(
    Schema.Struct({
      requirement: Schema.String,
      source: Schema.String,
      status: Schema.Literals(["fulfilled", "gap", "not-applicable"]),
      evidence: Schema.String,
      planRefs: Schema.Array(Schema.Number),
      unchangedMinor: Schema.optional(Schema.NullOr(Schema.Number)),
    }),
  ),
  verdict: Schema.Literals(["fulfilled", "gaps", "blocked"]),
  summary: Schema.String,
});

// Backlog, gate reports and selections are validated by lib/backlog.ts; the journal keeps them as JSON.
export const Json = Schema.Json;
