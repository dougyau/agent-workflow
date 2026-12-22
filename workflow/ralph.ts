// V4 keeps its journal order. V5 schedules independent work before serial verification.
// Start: t3 workflow start ralph --key <spec-id> --input '{"repo":"/abs/repo","spec":".ralph/plans/x.md"}'
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import * as B from "./lib/backlog.ts";
import { batches } from "./lib/batches.ts";
import { ensureExcluded, ensureWorktree, ralphBase, useWorktree } from "./lib/git.ts";
import { io } from "./lib/io.ts";
import { Compliance, PayloadV4, Setup } from "./lib/schemas.ts";

import { supervisedStep } from "./lib/recovery.ts";

const { workflow } = T3;
const SPEC_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

type ComplianceReport = typeof Compliance.Type;

/** The obligations a compliance report leaves open, or why the report cannot be trusted. */
const complianceGaps = (report: ComplianceReport, planned: number): { gaps: string[] } | { invalid: string } => {
  if (report.verdict === "blocked") return { invalid: `compliance could not check: ${report.summary}` };
  if (report.obligations.length === 0) return { invalid: "compliance returned no obligations" };
  if (report.obligations.every((item) => item.status === "not-applicable")) {
    return { invalid: "compliance found every obligation not applicable" };
  }
  const covered = new Set<number>();
  for (const row of report.obligations) {
    if (!row.requirement.trim() || !row.source.trim() || !row.evidence.trim()) {
      return { invalid: "Every spec obligation needs a requirement, source and evidence." };
    }
    for (const ref of row.planRefs) {
      if (!Number.isInteger(ref) || ref < 1 || ref > planned) return { invalid: "Invalid plan obligation reference" };
      covered.add(ref);
    }
  }
  if (covered.size !== planned) return { invalid: "Missing coverage of planned obligations" };
  if (report.verdict === "gaps" && !report.obligations.some(row => row.status === "gap")) {
    return { invalid: "Compliance reported gaps without identifying them" };
  }
  // A gap in the inventory always blocks automatic completion.
  return {
    gaps: report.obligations
      .filter((item) => item.status === "gap")
      .map((item) => `Compliance: ${item.requirement} (${item.source}). ${item.evidence}`),
  };
};

// ---- workflow ------------------------------------------------------------------------------

const ralph = (version: 4 | 5 | 6 | 7) => workflow(
  "ralph",
  {
    version,
    payload: PayloadV4,
    asks: {
      blocked: "Worker blocked",
      "dispatcher-failed": "Dispatcher could not run",
      "needs-decision": "Task keeps stalling",
      "review-incomplete": "Review could not finish",
      "final-incomplete": "Final check could not finish",
    },
  },
  Effect.fn(function* (payload) {
    const step = version >= 6 ? supervisedStep(payload) : T3.step;
    const setup = yield* step(
      "setup",
      { returns: Setup },
      io(async () => {
        const repo = resolve(payload.repo);
        const specPath = isAbsolute(payload.spec) ? payload.spec : join(repo, payload.spec);
        const specId = basename(specPath).replace(/\.md$/, "");
        if (!SPEC_ID.test(specId)) throw new Error(`spec id "${specId}" must match ${SPEC_ID}`);
        const specText = await readFile(specPath, "utf8");
        if (payload.worktree && payload.base) throw new Error("give base or worktree, not both");
        await ensureExcluded(repo, ".ralph/");
        const worktree = payload.worktree
          ? await useWorktree({ repo, path: payload.worktree })
          : await ensureWorktree({
              repo,
              path: join(dirname(repo), "worktrees", basename(repo), `ralph-${specId}`),
              branch: `ralph/${specId}`,
              base: payload.base ?? "HEAD",
            });
        const specDigest = B.digest(specText);
        const loaded = await B.load(worktree.path, specId, specDigest);
        const noted = B.addNotes(loaded, payload.notes ?? []);
        // The first run's base: a later run on the same backlog still reviews the whole branch. A
        // backlog from before `base` was kept, with done tasks, starts where ralph's first commit
        // for this spec does.
        const recover = noted.base === undefined && noted.tasks.some((task) => task.status === "done");
        const base = noted.base ?? (recover ? await ralphBase(worktree.path, specId) : undefined) ?? worktree.baseSha;
        const backlog = noted.base ? noted : { ...noted, base };
        if (backlog !== loaded) await B.save(worktree.path, backlog);
        return {
          repo,
          specId,
          specText,
          ...(version >= 5 && payload.thread && payload.supervise !== false ? { commId: randomUUID() } : {}),
          ...(version >= 6 ? { poolId: randomUUID() } : {}),
          ...(version === 7 ? { v7: true, codegraph: existsSync(join(worktree.path, ".codegraph")) } : {}),
          supervised: Boolean(payload.thread && payload.supervise !== false),
          specDigest,
          worktree: worktree.path,
          branch: worktree.branch,
          baseSha: base,
          backlog,
        };
      }),
    );
    return yield* batches(payload, setup, complianceGaps, version >= 5, step);
  }),
);

export default [ralph(4), ralph(5), ralph(6), ralph(7)];
