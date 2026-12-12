import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelChoice } from "./council-core.ts";
import { mustRun } from "./exec.ts";

// T3 continues a thread with its saved selection. Set an absolute value so an interrupted
// step can be retried safely, then check the selection returned by the same command.
export async function configureEffort(repo: string, threadId: string, worker: ModelChoice, effort: string) {
  const cli = process.env.T3CODE_CLI_PATH || join(homedir(), ".t3", "bin", "t3");
  const output = await mustRun(cli, [
    "thread", "configure", threadId, "--provider", worker.instanceId, "--model", worker.model,
    "--option", `reasoningEffort=${effort}`, "--json",
  ], { cwd: repo, timeoutMs: 30_000 });
  const selection: ModelChoice = JSON.parse(output);
  if (selection.instanceId !== worker.instanceId || selection.model !== worker.model ||
      !selection.options?.some(option => option.id === "reasoningEffort" && option.value === effort)) {
    throw new Error(`T3 did not confirm ${worker.model} at ${effort} for the worker. Check t3 thread configure before resuming.`);
  }
  return effort;
}
