// Start: t3 workflow start ralph --key <spec-id> --input '{"repo":"/abs/repo","spec":".ralph/plans/x.md"}'
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import * as B from "./lib/backlog.ts";
import { batches } from "./lib/batches.ts";
import { ensureExcluded, ensureWorktree, useWorktree } from "./lib/git.ts";
import { io } from "./lib/io.ts";
import { RalphPayload, Setup } from "./lib/schemas.ts";

import { supervisedStep } from "./lib/recovery.ts";

const { workflow } = T3;
const SPEC_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export default workflow(
  "ralph",
  {
    version: 8,
    payload: RalphPayload,
    asks: {
      blocked: "Worker blocked",
      "dispatcher-failed": "Dispatcher could not run",
      "needs-decision": "Task keeps stalling",
      "review-incomplete": "Review could not finish",
      "final-incomplete": "Final check could not finish",
    },
  },
  Effect.fn(function* (payload) {
    const step = supervisedStep(payload);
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
        const base = noted.base ?? worktree.baseSha;
        const backlog = noted.base ? noted : { ...noted, base };
        if (backlog !== loaded) await B.save(worktree.path, backlog);
        return {
          repo,
          specId,
          specText,
          ...(payload.thread && payload.supervise !== false ? { commId: randomUUID(), supervisorActions: true } : {}),
          poolId: randomUUID(),
          recoveryWaits: true, adaptiveProbes: true, resourcePhases: true, codegraph: existsSync(join(worktree.path, ".codegraph")),
          supervised: Boolean(payload.thread && payload.supervise !== false),
          specDigest,
          worktree: worktree.path,
          branch: worktree.branch,
          baseSha: base,
          backlog,
        };
      }),
    );
    return yield* batches(payload, setup, supervisedStep(payload, true));
  }),
);
