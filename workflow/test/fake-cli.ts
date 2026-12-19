import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

// Child processes need the original process.env object on Node 26.
export function setupTestEnv(t: TestContext, root: string) {
  const env = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
    Object.assign(process.env, env);
  });
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete process.env[key];
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  installFakeCli(root);
}

// Only in a test's isolated process.env. Never configure a real T3 thread.
export function installFakeCli(root: string) {
  const cli = join(root, "t3");
  process.env.T3CODE_HOME = root;
  process.env.T3CODE_CLI_PATH = cli;
  writeFileSync(cli, `#!/bin/sh
set -eu
test "$1 $2 $3" = "thread configure worker-1-1"
test "$4 $5 $6 $7 $8" = "--provider codex --model gpt-6.3-astra --option"
test "\${10}" = "--json"
echo "$9" >> "$0.calls"
printf '{"instanceId":"codex","model":"gpt-6.3-astra","options":[{"id":"reasoningEffort","value":"%s"}]}' "\${9#reasoningEffort=}"
`, { mode: 0o755 });
}
