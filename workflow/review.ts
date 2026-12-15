// Council review as a workflow: one round of two or more members from different providers,
// reviewing in parallel and read-only, then a synthesis that checks every finding against the code.
// Fixing and re-reviewing is the caller's job: start another run with `prior` set.
//
// Start: t3 workflow start review --key <name> --input '{"project":"/abs/repo",
//   "target":{"kind":"diff","reference":"my change","base":"main"},"brief":"what it must do"}'
import * as Core from "./lib/council-core.ts";
import { round, Target } from "./lib/council.ts";
import { io } from "./lib/io.ts";
import { readModelsFile, reviewSettings } from "./lib/models.ts";
import { Model, ReviewSettings } from "./lib/schemas.ts";

const { workflow, step, stop, title, tags } = T3;

const Payload = Schema.Struct({
  /** Registered T3 project (folder or id). */
  project: Schema.String,
  /** The folder to review when it is not the project root, e.g. a worktree. */
  checkout: Schema.optional(Schema.String),
  target: Target,
  /** Requirements with their sources, non-goals, and verification already done. */
  brief: Schema.String,
  providerPrompts: Schema.optional(Schema.Boolean),
  members: Schema.optional(Schema.Array(Model)),
  synthesizer: Schema.optional(Model),
  /** Minimum score on each question for "admit". Default from models.json, else 10. */
  threshold: Schema.optional(Schema.Number),
  /** For a round after fixes: earlier findings and dispositions, and what changed since. */
  prior: Schema.optional(Schema.String),
});

export default workflow(
  "review",
  { version: 1, payload: Payload },
  Effect.fn(function* (payload) {
    const settings = yield* step(
      "models",
      { returns: ReviewSettings },
      io(async () => JSON.parse(JSON.stringify(reviewSettings(await readModelsFile(), payload)))),
    );
    const problem = Core.membersProblem(settings.members);
    if (problem) return yield* stop(problem);
    yield* title(`council: ${payload.target.reference}`.slice(0, 200));
    yield* tags(["council"]);

    const result = yield* round("review", {
      project: payload.project,
      checkout: payload.checkout ?? payload.project,
      target: payload.target,
      brief: payload.brief,
      providerPrompts: payload.providerPrompts,
      members: settings.members,
      synthesizer: settings.synthesizer ?? undefined,
      threshold: settings.threshold,
      prior: payload.prior,
    });
    return { ...result, table: Core.councilTable([result.scores]) };
  }),
);
