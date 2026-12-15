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
  /** Council repair limit per batch (per task for v2 and v3). */
  maxRepairs: Schema.optional(Schema.Number),
  /** Notes for the dispatcher and workers, as if a person had answered them (host facts, rulings). */
  notes: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The thread that started the run (its T3CODE_THREAD_ID). It gets each cycle's result, each
   * question and the end as JSON.
   */
  thread: Schema.optional(Schema.String),
};

// Pending v2 runs keep their original input, even before setup.
export const Payload = Schema.Struct(payloadFields);
export const PayloadV3 = Schema.Struct({
  ...payloadFields,
  providerPrompts: Schema.optional(Schema.Boolean),
  /** Only the person launching this run may declare ignored build or test cache paths. Never inherited. */
  reviewCachePaths: Schema.optional(Schema.Array(Schema.String)),
});
export const PayloadV4 = Schema.Struct({
  ...payloadFields,
  providerPrompts: Schema.optional(Schema.Boolean),
});

export const Gate = Schema.Struct({
  id: Schema.String,
  command: Schema.String,
  cwd: Schema.optional(Schema.String),
  timeoutMs: Schema.optional(Schema.Number),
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
  select: Schema.NullOr(Schema.String),
  changes: Schema.Array(Change),
  acceptance: Schema.NullOr(Schema.Array(Gate)),
  guide: Schema.NullOr(Schema.String),
  records: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  reason: Schema.String,
});

/** What the dispatcher returns once its answer file is written. */
export const DispatchDone = Schema.Struct({ summary: Schema.String });

export const WorkerResult = Schema.Struct({
  work: Schema.String,
  status: Schema.Literals(["complete", "continue", "gaps", "blocked"]),
  remaining: Schema.Array(Schema.String),
  findings: Schema.optional(Schema.Array(Schema.String)),
  handoff: Schema.optional(Schema.String),
  commitMessage: Schema.optional(Schema.String),
});

export const Setup = Schema.Struct({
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
export const RalphModels = Schema.Struct(modelFields);
export const RalphModelsV3 = Schema.Struct({
  ...modelFields,
  finalMembers: Schema.optional(Schema.Array(Model)),
  repairEfforts: Schema.optional(Schema.Array(Schema.Literals(["medium", "high"]))),
});
export const RalphModelsV4 = Schema.Struct({
  ...modelFields,
  adaptive: Schema.Boolean,
  final: ReviewSettings,
});

/** What the compliance agent returns: every obligation of the spec, and whether it is met. */
const complianceSchema = (v4: boolean) => Schema.Struct({
  obligations: Schema.Array(
    Schema.Struct({
      requirement: Schema.String,
      source: Schema.String,
      status: Schema.Literals(["fulfilled", "gap", "not-applicable"]),
      evidence: Schema.String,
      ...(v4 ? { unchangedMinor: Schema.optional(Schema.NullOr(Schema.Number)) } : {}),
    }),
  ),
  verdict: Schema.Literals(["fulfilled", "gaps", "blocked"]),
  summary: Schema.String,
});

export const Compliance = complianceSchema(false);
export const ComplianceV4 = complianceSchema(true);

// Backlog, gate reports and selections are validated by lib/backlog.ts; the journal keeps them as JSON.
export const Json = Schema.Json;
