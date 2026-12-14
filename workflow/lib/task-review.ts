// Only Ralph v3 task rounds journal checkout evidence.
import { digest, type Backlog, type NewTask } from "./backlog.ts";
import { captureTree, fields, readGit, treeDelta, untrackedHash } from "./capture.ts";
import { consult, diffMaterial, memberMessage, type RoundInput } from "./council.ts";
import { messageLimit } from "./delivery.ts";
import { fingerprint, headSha, onBranch } from "./git.ts";
import { display as displayPath, ignoredDigest, ignoredHints } from "./ignored.ts";
import { io } from "./io.ts";

const { step } = T3;

export type CheckoutState = { before: string; untrackedHash: string | null; tree?: string | null; ignoredDigest?: string };

export const checkoutState = async (checkout: string): Promise<CheckoutState> => ({
  before: await fingerprint(checkout),
  untrackedHash: await untrackedHash(checkout).catch(() => null),
});

export const differs = (expected: CheckoutState, live: CheckoutState) =>
  expected.before !== live.before || (expected.untrackedHash !== null && live.untrackedHash !== null
    && expected.untrackedHash !== live.untrackedHash);

/** A timeout alone never authorizes adopting edits or resetting a new commit. */
export const canRetryReview = async (
  checkout: string, branch: string, reviewed: CheckoutState,
  records: readonly string[], reviewCachePaths: readonly string[],
) => {
  if (!reviewed.ignoredDigest || !reviewed.untrackedHash) return false;
  const ignored = await ignoredDigest(checkout, { records, reviewCachePaths });
  if (ignored?.digest !== reviewed.ignoredDigest) return false;
  await onBranch(checkout, branch);
  const current = await checkoutState(checkout);
  return current.untrackedHash !== null && !differs(reviewed, current);
};

type TaskReview = {
  gated: CheckoutState;
  branch: string;
  head: string;
  attempt: number;
  cycle: number;
  index: number;
  task: NewTask;
  backlog: Backlog;
  repair: Repair | null;
  reviewCachePaths: readonly string[];
};

const Prepared = Schema.Struct({
  material: Schema.String,
  exclusions: Schema.Array(Schema.String),
  mode: Schema.Literals(["full", "incremental"]),
  previous: Schema.NullOr(Schema.Struct({
    round: Schema.String,
    attempt: Schema.Number,
    before: Schema.String,
  })),
  reason: Schema.String,
  before: Schema.String,
  untrackedHash: Schema.NullOr(Schema.String),
  mutated: Schema.Boolean,
  reference: Schema.NullOr(Schema.Struct({
    version: Schema.Literal(1),
    cycle: Schema.Number,
    task: Schema.String,
    checkout: Schema.String,
    branch: Schema.String,
    head: Schema.String,
    scope: Schema.String,
    round: Schema.String,
    attempt: Schema.Number,
    tree: Schema.String,
    ignoredDigest: Schema.String,
    untrackedHash: Schema.String,
    exclusions: Schema.Array(Schema.String),
  })),
});

// The journal bounds the run. A failed capture still supersedes the preceding repair.
export type Repair = {
  round: string;
  attempt: number;
  before: string;
  reference: (typeof Prepared.Type)["reference"];
};

const scopeOf = (task: NewTask, backlog: Backlog, caches: readonly string[]) => {
  const { id, title, goal, expectedResult, specRefs, dependsOn, gates, metric } = task;
  const { specId, specDigest, guide, human, records } = backlog;
  return digest(JSON.stringify([
    specId, specDigest, id, title, goal, expectedResult, specRefs, dependsOn,
    gates.map(g => [g.id, g.command, g.cwd, g.timeoutMs]),
    metric && [metric.command, metric.unit, metric.target], guide, human, records ?? [], caches,
  ]));
};

const comparison = async (checkout: string, head: string, index: number, from: string, to: string, signal: AbortSignal) => {
  const result = await treeDelta(checkout, from, to, signal);
  if (result.mode === "full") return result;
  try {
    const stat = await readGit(checkout, [
      "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--stat", "--summary", head, to, "--",
    ], { signal, maxBytes: 120_000 });
    if (stat.overflow) return { mode: "full" as const, reason: "Cumulative statistics exceed budget" };
    const material = [
      `Solo diferencias desde la ronda ${index - 1} hasta ${index}. El cambio total está en el checkout.`,
      result.delta ? `Begin patch\n${result.delta}End patch`
        : "No verified differences between these states. This alone admits nothing. Verify the findings.",
      `Cumulative statistics and new paths against ${head}:\n${stat.bytes.toString()}`,
    ].join("\n\n");
    return { mode: result.mode, reason: result.reason, material };
  } catch {
    return { mode: "full" as const, reason: "Cumulative statistics unavailable" };
  }
};

const access = (head: string, exclusions: readonly string[]) =>
  `Run git diff ${head} -- and git ls-files --others --exclude-standard. Use -z for ambiguous paths.\n\n` +
  `Ignored cache exclusions from the digest: ${JSON.stringify(exclusions)}`;

const prepare = async (prefix: string, input: RoundInput, review: TaskReview) => {
  const { checkout, target } = input;
  const { branch, head, attempt, cycle, index, task, backlog, repair, reviewCachePaths } = review;
  const records = backlog.records ?? [];
  const previous = repair && { round: repair.round, attempt: repair.attempt, before: repair.before };
  const prior = repair?.reference;
  const verifyBase = async () => {
    await onBranch(checkout, branch);
    if (await headSha(checkout) !== head) throw new Error(`Expected trusted HEAD ${head} on ${branch}`);
  };
  await verifyBase();
  const before = await fingerprint(checkout);
  const signal = AbortSignal.timeout(60_000);
  const first = await untrackedHash(checkout, signal).catch(() => null);
  const changedAfterGates = () => ({ before, previous, untrackedHash: first, material: "", exclusions: [],
    mode: "full" as const, reason: "Checkout changed after gates", reference: null, mutated: true });
  if (differs(review.gated, { before, untrackedHash: first })) return changedAfterGates();
  const paths = await readGit(checkout, ["ls-files", "--others", "--exclude-standard", "-z"], { maxBytes: 120_000 }).catch(() => null);
  const untracked = !paths ? "List omitted because it could not be read. Inspect the checkout."
    : paths.overflow ? "List omitted for size. Inspect the checkout." : fields(paths.bytes).map(displayPath).join("\n");
  const hints = await ignoredHints(checkout, target.ignoredSince, records);
  const ignored = await ignoredDigest(checkout, { records, reviewCachePaths, signal });
  // A replay can pause after the automatic regate and before this prepare step.
  if (review.gated.ignoredDigest && (!first || ignored?.digest !== review.gated.ignoredDigest)) return changedAfterGates();
  const scope = ignored && scopeOf(task, backlog, ignored.declaration);
  let fallback = !repair ? "Full task review"
    : !prior ? "Previous capture unavailable"
    : prior.round !== `review-${cycle}-${index - 1}` || prior.attempt >= attempt
      || prior.cycle !== cycle || prior.task !== task.id || prior.checkout !== checkout
      || prior.branch !== branch || prior.head !== head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(prior.tree)
      ? "Incompatible repair reference"
    : prior.scope !== scope ? "Review scope changed"
    : JSON.stringify(prior.exclusions) !== JSON.stringify(ignored?.exclusions) ? "Cache exclusions changed"
    : prior.ignoredDigest !== ignored?.digest ? "Ignored digest changed"
    : null;
  // Writing the current tree can recreate missing objects from the earlier round.
  if (!fallback && prior) {
    await readGit(checkout, ["rev-list", "--objects", "--quiet", prior.tree], {
      signal, env: { GIT_NO_REPLACE_OBJECTS: "1" },
    }).catch(() => { fallback = "Previous tree or object unavailable"; });
  }
  const from = fallback ? undefined : prior?.tree;
  const capture = await captureTree(checkout, head, from, signal);
  const compared = from && capture && first === capture.untrackedHash
    ? await comparison(checkout, head, index, from, capture.tree, signal)
    : null;
  const exclusions = ignored?.exclusions ?? [];
  const context = [access(head, exclusions), hints].filter(Boolean).join("\n\n");
  // Both members receive the same composed message, including criteria and history.
  const fits = (material: string) => memberMessage(input, material).length <= messageLimit;
  const candidate = compared?.mode === "incremental" ? `${compared.material}\n\n${context}` : "";
  const incremental = candidate && fits(candidate) ? candidate : "";
  const full = async () => {
    const compose = (diff: string) => [
      "Review the full change. Lists may be partial, grouped or missing data. Even with an empty diff, inspect the checkout directly.",
      context, diff, untracked && `Untracked files (read them in the checkout):\n${untracked}`,
    ].filter(Boolean).join("\n\n");
    const ordinary = compose(await diffMaterial(checkout, head, undefined, ""));
    if (fits(ordinary)) return ordinary;
    const stat = await readGit(checkout, ["diff", "--shortstat", head, "--"]).catch(() => null);
    if (!stat) return compose("Diff summary unavailable (patch omitted for size). Inspect the checkout.");
    return compose(`Diff summary (patch omitted for size): ${stat.bytes.toString().trim() || "No tracked changes."}`);
  };
  let material = incremental || await full();
  const last = await untrackedHash(checkout, signal).catch(() => null);
  const timedOut = signal.aborted;
  const hash = first === last ? first : null;
  if (incremental && (!hash || timedOut)) material = await full();
  const after = await fingerprint(checkout);
  await verifyBase();

  const mutated = before !== after || (first !== null && last !== null && first !== last)
    || (capture !== null && [first, last].some(hash => hash !== null && hash !== capture.untrackedHash));
  const reference = !mutated && !timedOut && capture && ignored && hash && scope
    ? { version: 1 as const, round: prefix, attempt, cycle, task: task.id, checkout, branch, head, scope,
        tree: capture.tree, ignoredDigest: ignored.digest, untrackedHash: hash, exclusions: ignored.exclusions }
    : null;
  const reason = mutated ? "Checkout changed during preparation"
    : timedOut ? "Capture timed out"
    : !hash ? "Untracked hash unavailable"
    : !capture ? "Tree capture unavailable"
    : !ignored ? "Ignored digest unavailable"
    : candidate && !incremental ? "Incremental member message exceeds budget"
    : compared?.reason ?? fallback ?? "Comparison unavailable";
  const mode: "incremental" | "full" = reference && incremental ? "incremental" : "full";
  if (mutated) material = "";
  return { before, previous, untrackedHash: hash, material, exclusions, mode, reason, reference, mutated };
};

export const taskRound = (prefix: string, input: RoundInput, task: TaskReview) =>
  Effect.gen(function* () {
    const saved = yield* step(`${prefix}-prepare`, { returns: Prepared }, io(() => prepare(prefix, input, task)));
    const prepared = Schema.decodeUnknownSync(Prepared)(saved);
    const { previous, reference } = prepared;
    if (previous?.round !== task.repair?.round || previous?.attempt !== task.repair?.attempt
      || previous?.before !== task.repair?.before || (prepared.mode === "incremental" && (!reference || !task.repair?.reference))
      || (reference && (reference.round !== prefix || reference.attempt !== task.attempt
        || reference.untrackedHash !== prepared.untrackedHash || prepared.mutated))) {
      throw new Error(`Invalid review reference in ${prefix}-prepare`);
    }
    const reviewed = {
      before: prepared.before,
      untrackedHash: prepared.untrackedHash ?? task.gated.untrackedHash,
      tree: task.gated.tree ?? reference?.tree,
      ignoredDigest: reference?.ignoredDigest,
    };
    const changed = async () => {
      const live = await checkoutState(input.checkout);
      return prepared.mutated || differs(reviewed, live) || (!!task.gated.ignoredDigest &&
        (await ignoredDigest(input.checkout, {
          records: task.backlog.records ?? [], reviewCachePaths: task.reviewCachePaths,
        }))?.digest !== task.gated.ignoredDigest);
    };
    const description = [
      `Material omitted for size. Delivered mode: ${prepared.mode}. Rounds: ${previous ? previous.round + " to " : ""}${prefix}.`,
      access(task.head, prepared.exclusions),
      "Inspect the checkout directly and run git ls-files --others --ignored --exclude-standard -z.",
    ].join("\n\n");
    const round = yield* consult(prefix, prepared.mutated ? { ...input, members: [] } : input, prepared.material, changed,
      { limit: messageLimit, description });
    const repair = round.verdict === "revise"
      ? { round: prefix, attempt: task.attempt, before: prepared.before, reference: prepared.reference }
      : null;
    return { round: prepared.mutated ? { ...round, reason: prepared.reason } : round, repair, reviewed };
  });
