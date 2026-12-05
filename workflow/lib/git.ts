// Git operations the workflow runs itself (agents never commit). Every function is
// idempotent, because a step can run again after a crash or a resume.
import { spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { mustRun, runCommand } from "./exec.ts";

const git = (cwd: string, ...args: string[]) => mustRun("git", args, { cwd, timeoutMs: 60_000 });

/** Create the run's worktree on `branch` from `base`, or reuse it if it is already there. */
export const ensureWorktree = async (input: {
  readonly repo: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
}): Promise<{ readonly path: string; readonly branch: string; readonly baseSha: string }> => {
  if (!existsSync(input.path)) {
    const branchExists =
      (await runCommand("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${input.branch}`], {
        cwd: input.repo,
      })).code === 0;
    await git(
      input.repo,
      "worktree",
      "add",
      ...(branchExists ? [input.path, input.branch] : ["-b", input.branch, input.path, input.base]),
    );
  }
  const current = await git(input.path, "rev-parse", "--abbrev-ref", "HEAD");
  if (current !== input.branch) {
    throw new Error(`${input.path} is on ${current}, expected ${input.branch}`);
  }
  const baseSha = await git(input.repo, "rev-parse", input.base);
  return { path: input.path, branch: input.branch, baseSha };
};

export const headSha = (cwd: string) => git(cwd, "rev-parse", "HEAD");

/** `git status --porcelain`, including untracked files. Empty means clean. */
export const status = (cwd: string) => git(cwd, "status", "--porcelain=v1", "--untracked-files=all");

/** Keep `pattern` out of git in every worktree of the repository (info/exclude is shared). */
export const ensureExcluded = async (cwd: string, pattern: string) => {
  const common = resolve(cwd, await git(cwd, "rev-parse", "--git-common-dir"));
  const file = join(common, "info", "exclude");
  const current = existsSync(file) ? await readFile(file, "utf8") : "";
  if (current.split("\n").includes(pattern)) return;
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${current.endsWith("\n") || current === "" ? "" : "\n"}${pattern}\n`);
};

const hashOutput = (cwd: string, args: ReadonlyArray<string>, hash: Hash) =>
  new Promise<void>((done, fail) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.on("data", (chunk) => hash.update(chunk));
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done() : fail(new Error(`git ${args[0]} exited ${code}`))));
  });

/**
 * A digest of the checkout as git sees it: HEAD, every tracked change and every
 * non-ignored untracked file. Equal digests before and after the gates mean the
 * gates changed nothing.
 */
export const fingerprint = async (cwd: string) => {
  const hash = createHash("sha256");
  hash.update(await headSha(cwd));
  await hashOutput(cwd, ["diff", "HEAD", "--binary", "--no-color"], hash);
  const untracked = (await git(cwd, "ls-files", "--others", "--exclude-standard", "-z"))
    .split("\0")
    .filter(Boolean)
    .sort();
  for (const path of untracked) {
    hash.update(`\0${path}\0`);
    hash.update(await readFile(join(cwd, path)).catch(() => Buffer.from("<unreadable>")));
  }
  return hash.digest("hex");
};

/**
 * Commit everything in the worktree. Returns the new HEAD, or the current one when
 * there is nothing to commit (a re-run after the commit already happened).
 */
export const commitAll = async (cwd: string, message: string) => {
  if ((await status(cwd)) !== "") {
    await git(cwd, "add", "--all");
    await git(cwd, "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--message", message);
  }
  return headSha(cwd);
};

/** Throw away uncommitted work so the next attempt starts from the last good commit. */
export const resetToHead = async (cwd: string) => {
  await git(cwd, "reset", "--hard", "--quiet", "HEAD");
  await git(cwd, "clean", "-fd", "--quiet");
  return headSha(cwd);
};

/** Where `branch` left `base`: the commit a review of the whole branch compares with. */
export const mergeBase = (cwd: string, base: string, branch = "HEAD") => git(cwd, "merge-base", base, branch);
