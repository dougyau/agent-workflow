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

export function* deliver(name: string, dir: string, brief: string) {
  if (brief.length <= messageLimit) return brief;
  return yield* T3.step(`${name}-brief`, { returns: Schema.String }, io(() => storeBrief(dir, brief)));
}

export const localAgent = (dir: string) => (name: string, options: Parameters<typeof T3.agent.try>[1]) =>
  Effect.gen(function* () {
    const brief = yield* deliver(name, dir, options.brief);
    return yield* T3.agent.try(name, { ...options, brief });
  });
