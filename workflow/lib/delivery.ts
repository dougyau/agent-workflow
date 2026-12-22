// A local handoff for requests that cannot travel in a T3 message.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { io } from "./io.ts";

export const messageLimit = 120_000;

export async function storeBrief(dir: string, brief: string) {
  const hash = createHash("sha256").update(brief).digest("hex");
  const folder = join(dir, "briefs");
  const file = join(folder, hash + ".md");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, brief, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (await readFile(file, "utf8") !== brief) throw new Error(`Brief mismatch at ${file}`);
  return `The complete instructions for this step are in the local file ${JSON.stringify(file)}.
Read it in full before acting, in chunks if necessary. Verify SHA-256 ${hash}.
If missing, incomplete or mismatched, stop and report the problem. Follow its instructions and return the requested result.`;
}

export function* deliver(name: string, dir: string, brief: string, step = T3.step) {
  if (brief.length <= messageLimit) return brief;
  return yield* step(`${name}-brief`, { returns: Schema.String }, io(() => storeBrief(dir, brief)));
}

export const localAgent = (dir: string, run = T3.agent.try, step = T3.step) => (name: string, options: Parameters<typeof T3.agent.try>[1]) =>
  Effect.gen(function* () {
    const brief = yield* deliver(name, dir, options.brief, step);
    return yield* run(name, { ...options, brief });
  });

// Worker prose about callers or product cancellation is not an agent lifecycle event.
export const activeProcess = (message: string) =>
  /could not be stopped|\bstill running\b|\bmay still be (?:running|active|writing)\b/i.test(message);

export const unsafeRetry = (reason: string, workerReported = false) =>
  (!workerReported && /cancel/i.test(reason)) || /could not be stopped|may still be|still running/i.test(reason);

// Only read-only verification calls may be repeated. Keep successful peers journaled.
export const verifyAgent = (name: string, options: Parameters<typeof T3.agent.try>[1], fallback?: Generator<unknown, typeof options>) => Effect.gen(function* () {
  const answer = yield* T3.agent.try(name, options);
  if (answer.outcome !== "failed") return answer;
  const reason = answer.reason;
  if (unsafeRetry(reason)) return answer;
  if (fallback) return yield* T3.agent.try(name + "-fallback", yield* fallback);
  const transient = reason === "the agent's turn was stopped: it was not done after 1h" ||
    /\b(429|502|503|504|529|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b|rate limit|overloaded|temporarily unavailable|connection reset/i.test(reason);
  if (!transient) return answer;
  yield* T3.sleep(name + "-backoff", "15 seconds");
  return yield* T3.agent.try(name + "-retry", options);
});
