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
const ASTRA: ModelChoice = {
  instanceId: "codex",
  model: "gpt-6.3-astra",
  options: [{ id: "reasoningEffort", value: "medium" }],
};

const ASTRA_REVIEW: ModelChoice = {
  ...ASTRA,
  options: [{ id: "reasoningEffort", value: "high" }],
};

const NEON: ModelChoice = {
  instanceId: "antigravity",
  model: "gemini-4-neon",
  options: [{ id: "thought_level", value: "high" }],
};
const TASK_MEMBERS = [OPUS, ASTRA_REVIEW] as const;

/**
 * Used when neither the payload nor models.json names a model. Always explicit: the project or
 * server default may be a provider without plan mode (Pi), or one that waits on approvals.
 */
export const DEFAULTS = {
  ralph: { dispatcher: OPUS, worker: ASTRA, compliance: OPUS },
  review: { members: [...TASK_MEMBERS, NEON] as ReadonlyArray<ModelChoice>, synthesizer: null, threshold: 10 },
  architecture: { authors: [OPUS, ASTRA] as ReadonlyArray<ModelChoice>, judge: ASTRA },
} as const;

export interface ModelsFile {
  readonly ralph?: {
    readonly dispatcher?: ModelChoice;
    readonly worker?: ModelChoice;
    readonly taskMembers?: ReadonlyArray<ModelChoice>;
    readonly taskSynthesizer?: ModelChoice;
    readonly adaptiveWorker?: boolean;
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

type RalphOverrides = {
  readonly dispatcher?: ModelChoice;
  readonly worker?: ModelChoice;
  readonly review?: boolean;
  readonly compliance?: ModelChoice;
};

const roles = (file: ModelsFile, payload: RalphOverrides) => {
  const worker = payload.worker ?? file.ralph?.worker ?? DEFAULTS.ralph.worker;
  // Explicit worker selections stay fixed.
  const adaptive = !payload.worker && payload.review !== false &&
    (file.ralph?.adaptiveWorker ?? !file.ralph?.worker) &&
    worker.instanceId === "codex" && worker.model === ASTRA.model &&
    worker.options?.length === 1 && worker.options[0].id === "reasoningEffort" && worker.options[0].value === "medium";
  return {
    dispatcher: payload.dispatcher ?? file.ralph?.dispatcher ?? DEFAULTS.ralph.dispatcher,
    worker,
    adaptive,
    compliance: payload.compliance ?? file.ralph?.compliance ?? DEFAULTS.ralph.compliance,
  };
};

export const ralphModelsV4 = (file: ModelsFile, payload: RalphOverrides) => {
  const review = reviewSettings(file, {});
  return {
    ...roles(file, payload),
    review: {
      members: file.ralph?.taskMembers ?? TASK_MEMBERS,
      synthesizer: file.ralph?.taskSynthesizer ?? OPUS,
      threshold: review.threshold,
    },
    final: { ...review, synthesizer: review.synthesizer ?? OPUS },
  };
};

/** Legacy journals retain their original settings and worker effort schedule. */
export const ralphModels = (file: ModelsFile, payload: RalphOverrides, version: 2 | 3 = 2) => {
  const review = reviewSettings(file, {});
  const taskMembers = file.ralph?.taskMembers ?? file.review?.members ?? TASK_MEMBERS;
  const { dispatcher, worker, compliance, adaptive: enabled } = roles(file, payload);
  const adaptive = version === 3 && enabled;
  return {
    dispatcher,
    worker: adaptive ? { ...worker, options: [{ id: "reasoningEffort", value: "low" }] } : worker,
    ...(adaptive ? { repairEfforts: ["medium", "high"] } : {}),
    compliance,
    review: { ...review, members: taskMembers },
    ...(version === 3 ? { finalMembers: review.members } : {}),
  };
};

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
