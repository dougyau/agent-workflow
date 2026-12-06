// Which model each agent role uses. Precedence: the run's payload, then workflow/models.json,
// then the defaults below. Workflows read the file in a step when a run starts, so editing it
// needs no server restart and a resumed run keeps the models it started with.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ModelChoice } from "./council-core.ts";

const OPUS: ModelChoice = {
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "high" }],
};
const SOL: ModelChoice = {
  instanceId: "codex",
  model: "gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

const ASTRA: ModelChoice = {
  instanceId: "codex",
  model: "gpt-6.2-astra",
  options: [{ id: "reasoningEffort", value: "high" }],
};

/**
 * Used when neither the payload nor models.json names a model. Always explicit: the project or
 * server default may be a provider without plan mode (Pi), or one that waits on approvals.
 */
export const DEFAULTS = {
  ralph: { dispatcher: OPUS, worker: SOL, compliance: OPUS },
  review: { members: [OPUS, SOL] as ReadonlyArray<ModelChoice>, synthesizer: null, threshold: 10 },
  // Astra judges: it tends to be the strictest.
  architecture: { authors: [OPUS, SOL] as ReadonlyArray<ModelChoice>, judge: ASTRA },
} as const;

export interface ModelsFile {
  readonly ralph?: {
    readonly dispatcher?: ModelChoice;
    readonly worker?: ModelChoice;
    /** Checks the finished branch against every obligation of the spec. */
    readonly compliance?: ModelChoice;
  };
  readonly review?: {
    readonly members?: ReadonlyArray<ModelChoice>;
    readonly synthesizer?: ModelChoice | null;
    readonly threshold?: number;
  };
  readonly architecture?: {
    /** The two architects who each write a plan and attack the other's. */
    readonly authors?: ReadonlyArray<ModelChoice>;
    /** Verifies the attacks and writes the final plan. */
    readonly judge?: ModelChoice;
  };
}

export const MODELS_FILE = fileURLToPath(new URL("../models.json", import.meta.url));

/** The parsed file, or `{}` when there is none. A file that is not valid JSON fails loudly. */
export const readModelsFile = async (path = MODELS_FILE): Promise<ModelsFile> => {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(await readFile(path, "utf8")) as ModelsFile;
  } catch (cause) {
    throw new Error(`${path} is not valid JSON: ${cause instanceof Error ? cause.message : cause}`);
  }
};

/** ralph's agents, and the council (from models.json's `review`) it reviews each task with. */
export const ralphModels = (
  file: ModelsFile,
  payload: { readonly dispatcher?: ModelChoice; readonly worker?: ModelChoice; readonly compliance?: ModelChoice },
) => ({
  dispatcher: payload.dispatcher ?? file.ralph?.dispatcher ?? DEFAULTS.ralph.dispatcher,
  worker: payload.worker ?? file.ralph?.worker ?? DEFAULTS.ralph.worker,
  compliance: payload.compliance ?? file.ralph?.compliance ?? DEFAULTS.ralph.compliance,
  review: reviewSettings(file, {}),
});

export const reviewSettings = (
  file: ModelsFile,
  payload: {
    readonly members?: ReadonlyArray<ModelChoice>;
    readonly synthesizer?: ModelChoice;
    readonly threshold?: number;
  },
) => ({
  members: payload.members ?? file.review?.members ?? DEFAULTS.review.members,
  synthesizer: payload.synthesizer ?? file.review?.synthesizer ?? DEFAULTS.review.synthesizer,
  threshold: payload.threshold ?? file.review?.threshold ?? DEFAULTS.review.threshold,
});

export const architectureModels = (
  file: ModelsFile,
  payload: { readonly authors?: ReadonlyArray<ModelChoice>; readonly judge?: ModelChoice },
) => ({
  authors: payload.authors ?? file.architecture?.authors ?? DEFAULTS.architecture.authors,
  judge: payload.judge ?? file.architecture?.judge ?? DEFAULTS.architecture.judge,
});
