// Git operations the workflow runs itself (agents never commit). Every function is
// idempotent, because a step can run again after a crash or a resume.
import { spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { mustRun, runCommand } from "./exec.ts";

// Whole output: callers parse it (file lists, status), so a cut would hide paths.
const git = (cwd: string, ...args: string[]) =>
  mustRun("git", args, { cwd, timeoutMs: 60_000, maxOutput: Number.POSITIVE_INFINITY });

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
  const current = await currentBranch(input.path);
  if (current !== input.branch) {
    throw new Error(`${input.path} is on ${current}, expected ${input.branch}`);
  }
  const baseSha = await git(input.repo, "rev-parse", input.base);
  return { path: input.path, branch: input.branch, baseSha };
};

/**
 * Run in a worktree that already exists, such as the one of the thread that starts the run: the
 * run commits on the branch checked out there. It must be a linked worktree of `repo` (not its
 * main checkout), on a branch, with nothing uncommitted.
 */
export const useWorktree = async (input: {
  readonly repo: string;
  readonly path: string;
}): Promise<{ readonly path: string; readonly branch: string; readonly baseSha: string }> => {
  const path = await realpath(input.path).catch(() => {
    throw new Error(`worktree ${input.path} does not exist`);
  });
  const top = await realpath(await git(path, "rev-parse", "--show-toplevel"));
  if (top !== path) throw new Error(`${input.path} is not the root of a checkout (that is ${top})`);
  const common = async (cwd: string) => realpath(resolve(cwd, await git(cwd, "rev-parse", "--git-common-dir")));
  if ((await common(path)) !== (await common(input.repo))) {
    throw new Error(`${input.path} is not a worktree of ${input.repo}`);
  }
  if (path === (await realpath(await git(input.repo, "rev-parse", "--show-toplevel")))) {
    throw new Error(`${input.path} is the main checkout of ${input.repo}; give a linked worktree, or no worktree`);
  }
  const branch = await currentBranch(path);
  if (branch === "HEAD") throw new Error(`${input.path} is not on a branch (detached HEAD)`);
  const dirty = await status(path);
  if (dirty !== "") throw new Error(`${input.path} has uncommitted changes; commit or discard them first:\n${dirty}`);
  return { path, branch, baseSha: await headSha(path) };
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
export const commitAll = async (cwd: string, branch: string, message: string) => {
  await onBranch(cwd, branch);
  if ((await status(cwd)) !== "") {
    await git(cwd, "add", "--all");
    await git(cwd, "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--message", message);
  }
  return headSha(cwd);
};

/** Throw away uncommitted work, and any commit after `sha`, so the next attempt starts from `sha`. */
export const resetToHead = async (cwd: string, branch: string, sha = "HEAD") => {
  await onBranch(cwd, branch);
  await git(cwd, "reset", "--hard", "--quiet", sha);
  await git(cwd, "clean", "-fd", "--quiet");
  return headSha(cwd);
};

/** Turn commits an agent made after `sha` back into staged changes, so the workflow reviews and commits them. */
export const uncommitTo = async (cwd: string, branch: string, sha: string) => {
  await onBranch(cwd, branch);
  if ((await headSha(cwd)) !== sha) await git(cwd, "reset", "--soft", "--quiet", sha);
};

/**
 * The parent of the oldest commit on HEAD that ralph made for `specId`, if any. Only commits from before
 * the backlog kept its base carry this subject; it recovers the base of such a backlog.
 */
export const ralphBase = async (cwd: string, specId: string) => {
  const subject = `ralph(${specId}): `;
  const oldest = (await git(cwd, "log", "--topo-order", "--fixed-strings", `--grep=${subject}`, "--format=%H%x00%s"))
    .split("\n")
    .map((line) => line.split("\0"))
    .filter(([, title]) => title?.startsWith(subject))
    .at(-1)?.[0];
  return oldest === undefined ? undefined : git(cwd, "rev-parse", `${oldest}^`);
};

/**
 * The checked-out branch's full name without `refs/heads/`, or "HEAD" when detached. Never an
 * abbreviation, which a tag of the same name would make ambiguous.
 */
const currentBranch = async (cwd: string) => {
  const ref = (await runCommand("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd, timeoutMs: 60_000 })).stdout.replace(/\n$/, "");
  // Only the newline goes: a branch name may end in other whitespace.
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "HEAD";
};

/** Fail, changing nothing, when an agent left the checkout on another branch than the run's. */
export const onBranch = async (cwd: string, branch: string) => {
  const current = await currentBranch(cwd);
  if (current !== branch) {
    throw new Error(`the checkout is on ${current}, not the run's branch ${branch}; switch it back to ${branch}, then resume the run`);
  }
};

/** Where `branch` left `base`: the commit a review of the whole branch compares with. */
export const mergeBase = (cwd: string, base: string, branch = "HEAD") => git(cwd, "merge-base", base, branch);

export const IGNORED_LIST_MAX = 100;
export const IGNORED_CHANGED_MAX = 5_000;
export const IGNORED_SCAN_MAX = 100_000;
/**
 * Ignored folders that are never a task's output: the run's own state, git, and CodeGraph's
 * index, which updates itself as files change.
 */
const OWN_STATE = new Set([".ralph", ".git", ".codegraph"]);

/**
 * At most IGNORED_LIST_MAX lines for these paths: each path, or else the deepest folders that
 * bring the count under the limit, each as one line with its count of changed files.
 */
export const groupPaths = (paths: ReadonlyArray<string>): string[] => {
  if (paths.length <= IGNORED_LIST_MAX) return paths.map((path) => `- ${path}`);
  const deepest = Math.max(...paths.map((path) => path.split("/").length));
  for (let depth = deepest - 1; depth >= 1; depth--) {
    const groups = new Map<string, string[]>();
    for (const path of paths) {
      const parts = path.split("/");
      const key = parts.length > depth ? `${parts.slice(0, depth).join("/")}/` : path;
      groups.set(key, [...(groups.get(key) ?? []), path]);
    }
    if (groups.size <= IGNORED_LIST_MAX) {
      return [...groups].map(([key, members]) =>
        members.length === 1 ? `- ${members[0]}` : `- ${key} (${members.length} changed files)`,
      );
    }
  }
  return [`- ${paths[0].split("/")[0]}/ (${paths.length} changed files)`];
};

/**
 * Files git ignores that changed after `since` (epoch ms), as Markdown list lines. A task can keep
 * its output there on purpose (records, measurements), so a review must see it. Long lists are
 * grouped by folder; a folder with more than IGNORED_CHANGED_MAX changed files (build output) is
 * one line.
 */
export const ignoredChanges = async (cwd: string, since: number) => {
  const out = await git(cwd, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory");
  const roots = out.split("\0").filter(Boolean).map((root) => root.replace(/\/$/, ""));
  const lines: string[] = [];
  for (const root of roots.sort()) {
    if (OWN_STATE.has(root.split("/")[0])) continue;
    const changed: string[] = [];
    const pending = [root];
    let visited = 0;
    let stopped: "many" | "scan" | undefined;
    while (pending.length > 0 && !stopped) {
      const path = pending.pop()!;
      const info = await lstat(join(cwd, path)).catch(() => undefined);
      if (!info) continue;
      if (++visited > IGNORED_SCAN_MAX) stopped = "scan";
      else if (info.isDirectory()) {
        for (const entry of await readdir(join(cwd, path)).catch(() => [])) pending.push(`${path}/${entry}`);
      } else if (info.isFile() && info.mtimeMs > since) {
        changed.push(path);
        if (changed.length > IGNORED_CHANGED_MAX) stopped = "many";
      }
    }
    if (stopped === "many") {
      lines.push(`- ${root}/ (more than ${IGNORED_CHANGED_MAX} changed files, not listed)`);
      continue;
    }
    if (changed.length > 0) lines.push(...groupPaths(changed.sort()));
    if (stopped === "scan") lines.push(`- ${root}/ (not fully scanned; more files may have changed)`);
  }
  return lines;
};
