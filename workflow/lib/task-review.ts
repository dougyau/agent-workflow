// Only Ralph v3 task rounds journal checkout evidence.
import { captureTree, fields, readGit, untrackedHash } from "./capture.ts";
import { consult, diffMaterial, type RoundInput } from "./council.ts";
import { fingerprint, headSha, onBranch } from "./git.ts";
import { display as displayPath, ignoredDigest, ignoredHints } from "./ignored.ts";
import { io } from "./io.ts";

const { step } = T3;

type TaskReview = {
  branch: string;
  head: string;
  attempt: number;
  records: readonly string[];
  reviewCachePaths: readonly string[];
};

const Prepared = Schema.Struct({
  material: Schema.String,
  mode: Schema.Literal("full"),
  reason: Schema.String,
  before: Schema.String,
  untrackedHash: Schema.NullOr(Schema.String),
  mutated: Schema.Boolean,
  reference: Schema.NullOr(Schema.Struct({
    version: Schema.Literal(1),
    round: Schema.String,
    attempt: Schema.Number,
    tree: Schema.String,
    ignoredDigest: Schema.String,
    untrackedHash: Schema.String,
    exclusions: Schema.Array(Schema.String),
  })),
});

const prepare = async (prefix: string, { checkout, target }: RoundInput, task: TaskReview) => {
  const { branch, head, attempt, records, reviewCachePaths } = task;
  const verifyBase = async () => {
    await onBranch(checkout, branch);
    if (await headSha(checkout) !== head) throw new Error(`Expected trusted HEAD ${head} on ${branch}`);
  };
  await verifyBase();
  const before = await fingerprint(checkout);
  const signal = AbortSignal.timeout(60_000);
  const measure = () => untrackedHash(checkout, signal).catch(() => null);
  const first = await measure();
  const paths = await readGit(checkout, ["ls-files", "--others", "--exclude-standard", "-z"], { maxBytes: 120_000 });
  const untracked = paths.overflow ? "List omitted for size. Inspect the checkout." : fields(paths.bytes).map(displayPath).join("\n");
  const diff = await diffMaterial(checkout, head, undefined, untracked);
  const hints = await ignoredHints(checkout, target.ignoredSince, records);
  const capture = await captureTree(checkout, head, undefined, signal);
  const ignored = await ignoredDigest(checkout, { records, reviewCachePaths, signal });
  const last = await measure();
  const after = await fingerprint(checkout);
  await verifyBase();

  const mutated = before !== after || (first !== null && last !== null && first !== last)
    || (capture !== null && [first, last].some(hash => hash !== null && hash !== capture.untrackedHash));
  const hash = first === last ? first : null;
  const reference = !mutated && !signal.aborted && capture && ignored && hash
    ? { version: 1 as const, round: prefix, attempt, tree: capture.tree, ignoredDigest: ignored.digest,
        untrackedHash: hash, exclusions: ignored.exclusions }
    : null;
  const reason = mutated ? "Checkout changed during preparation"
    : signal.aborted ? "Capture timed out"
    : !hash ? "Untracked hash unavailable"
    : !capture ? "Tree capture unavailable"
    : !ignored ? "Ignored digest unavailable"
    : "Full task review";
  const material = mutated ? "" : [
    "Review the full change. Lists may be partial, grouped or missing data. Even with an empty diff, inspect the checkout directly.",
    `Run git diff ${head} -- and git ls-files --others --exclude-standard. Use -z for ambiguous paths.`,
    `Ignored cache exclusions from the digest: ${JSON.stringify(ignored?.exclusions ?? [])}`,
    hints, diff,
  ].join("\n\n");
  return { before, untrackedHash: hash, material, mode: "full" as const, reason, reference, mutated };
};

export const taskRound = (prefix: string, input: RoundInput, task: TaskReview) =>
  Effect.gen(function* () {
    const saved = yield* step(`${prefix}-prepare`, { returns: Prepared }, io(() => prepare(prefix, input, task)));
    const prepared = Schema.decodeUnknownSync(Prepared)(saved);
    if (prepared.reference && (prepared.reference.round !== prefix || prepared.reference.attempt !== task.attempt
      || prepared.reference.untrackedHash !== prepared.untrackedHash || prepared.mutated)) {
      throw new Error(`Invalid review reference in ${prefix}-prepare`);
    }
    const changed = async () => {
      const after = await fingerprint(input.checkout);
      const hash = await untrackedHash(input.checkout).catch(() => null);
      return prepared.mutated || after !== prepared.before
        || (prepared.untrackedHash !== null && hash !== null && hash !== prepared.untrackedHash);
    };
    return yield* consult(prefix, prepared.mutated ? { ...input, members: [] } : input, prepared.material, changed);
  });
