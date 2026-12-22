// Only directories allocated by this run may be recycled or removed.
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { mustRun, runCommand } from "./exec.ts";
import { changedLinks, DirtyModule, prepareModules } from "./submodules.ts";
import { patternsProblems, RECORD_MAX_BYTES } from "./records.ts";

const git = (cwd: string, ...args: string[]) => mustRun("git",
  ["-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", ...args],
  { cwd, timeoutMs: 120_000, maxOutput: Infinity });

const entry = (path: string) => lstat(path).catch(error => {
  if (error.code !== "ENOENT") throw error;
});
const poolName = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const slotName = /^[0-5]$/;

async function checkRoot(worktree: string, root: string, legacy = false) {
  const dir = join(worktree, ".ralph", "worktrees");
  const old = legacy && dirname(root) === dirname(worktree) && /^\.ralph-wave-[a-zA-Z0-9]{6}$/.test(basename(root));
  if (!old && (dirname(root) !== dir || !(poolName.test(basename(root)) ||
      legacy && /^(wave-\d+|batch-\d+-\d+-ahead)-[a-zA-Z0-9]{6}$/.test(basename(root))))) {
    throw new Error("Unknown Ralph worktree root: " + root);
  }
  for (const path of old ? [root] : [dirname(dir), dir, root]) {
    const info = await entry(path);
    if (info && !info.isDirectory()) throw new Error("Unsafe Ralph worktree directory: " + path);
  }
}

async function registered(worktree: string, cwd: string) {
  const listing = await git(worktree, "worktree", "list", "--porcelain", "-z");
  const tree = listing.split("\0\0").find(row => row.startsWith("worktree " + cwd + "\0"));
  if (tree && !tree.split("\0").includes("detached")) throw new Error("Slot switched branches: " + cwd);
  return !!tree;
}

async function owned(cwd: string) {
  const marker = cwd + ".owner";
  const info = await entry(marker);
  if (!info) return false;
  if (!info.isFile() || await readFile(marker, "utf8") !== cwd)
    throw new Error("Invalid slot owner: " + cwd);
  return true;
}

export async function releaseSlot(worktree: string, cwd: string) {
  const root = dirname(cwd);
  await checkRoot(worktree, root, true);
  if (!slotName.test(basename(cwd))) throw new Error("Invalid slot path: " + cwd);
  const info = await entry(cwd);
  if (info && !info.isDirectory()) throw new Error("Unsafe slot: " + cwd);
  const persistent = poolName.test(basename(root));
  if (persistent && !await owned(cwd)) {
    if (info) throw new Error("Unowned slot: " + cwd);
    return;
  }
  if (await registered(worktree, cwd)) {
    try {
      await git(worktree, "worktree", "remove", "--force", cwd);
    } catch (error) {
      // Indexers can recreate files after Git unregisters the checkout.
      if (await registered(worktree, cwd)) throw error;
    }
  } else if (info && (await entry(join(cwd, ".git")) ||
      !persistent && !(await entry(join(root, "index")))?.isFile())) {
    throw new Error("Unexpected unregistered checkout: " + cwd);
  }
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  if (persistent) await rm(cwd + ".owner", { force: true });
}

export async function releasePool(worktree: string, root: string) {
  await checkRoot(worktree, root);
  if (!await entry(root)) return;
  const entries = await readdir(root);
  const slots = new Set(entries.map(name => name.replace(/\.owner$/, "")).filter(n => slotName.test(n)));
  for (const slot of slots) {
    if (!await owned(join(root, slot))) throw new Error("Unowned slot: " + slot);
  }
  if (slots.size) for (const file of entries) {
    if (/^(index|[0-5]\.patch)$/.test(file)) await rm(join(root, file), { force: true });
  }
  for (const slot of slots) await releaseSlot(worktree, join(root, slot));
  await rmdir(root);
  await rmdir(dirname(root)).catch(error => {
    if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error;
  });
}

async function evidenceFile(cwd: string, path: string) {
  if (patternsProblems([path]).length || /[\\*?]/.test(path) || path.split("/").includes(".git"))
    throw new Error("Invalid evidence path " + path);
  if (!(await lstat(cwd)).isDirectory()) throw new Error("Unsafe evidence root: " + cwd);
  let file = cwd;
  for (const part of path.split("/")) {
    file = join(file, part);
    const info = await entry(file);
    if (info && (file === join(cwd, path) ? !info.isFile() || info.nlink !== 1 || info.size > RECORD_MAX_BYTES : !info.isDirectory()))
      throw new Error("Unsafe or oversized evidence " + path);
  }
  if ((await runCommand("git", ["check-ignore", "-q", "--", path], { cwd })).code !== 0)
    throw new Error("Evidence must be ignored by Git: " + path);
  return file;
}

export async function copyEvidence(from: string, to: string, paths: readonly string[], seed = false, validate = false) {
  const files = [];
  for (const path of paths) {
    const source = await evidenceFile(from, path);
    const dest = await evidenceFile(to, path);
    if (!seed) await stat(source);
    files.push({ source, dest });
  }
  if (validate) return;
  for (const { source, dest } of files) {
    if (seed) {
      // An old ignored output must never satisfy a fresh objective.
      await rm(dest, { force: true });
      continue;
    }
    await mkdir(dirname(dest), { recursive: true });
    const tmp = dest + "." + randomUUID();
    try {
      await copyFile(source, tmp);
      await rename(tmp, dest);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}

export async function checkoutSlot(repo: string, worktree: string, cwd: string, head: string,
  required: readonly string[], evidence: readonly string[]): Promise<void> {
  const root = dirname(cwd);
  await checkRoot(worktree, root);
  if (!slotName.test(basename(cwd))) throw new Error("Invalid slot path: " + cwd);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await entry(cwd);
  if (!await owned(cwd)) {
    if (info || await registered(worktree, cwd)) throw new Error("Unowned slot: " + cwd);
    await writeFile(cwd + ".owner", cwd, { flag: "wx" });
  }
  if (info) {
    if (!info.isDirectory() || !(await entry(join(cwd, ".git")))?.isFile() ||
        !await registered(worktree, cwd) || resolve(await git(cwd, "rev-parse", "--show-toplevel")) !== cwd)
      throw new Error("Unexpected cached checkout: " + cwd);
    if ((await changedLinks(cwd, "HEAD", head))?.length !== 0) {
      // Rebuild when Git would leave removed or repinned submodules in the checkout.
      await releaseSlot(worktree, cwd);
      return checkoutSlot(repo, worktree, cwd, head, required, evidence);
    }
    await git(cwd, "reset", "--hard", head);
    await git(cwd, "clean", "-fd");
  } else {
    await git(worktree, "worktree", "add", "--force", "--detach", cwd, head);
  }
  try {
    await prepareModules(worktree, cwd, required, repo);
  } catch (error) {
    if (!info || !(error instanceof DirtyModule)) throw error;
    await releaseSlot(worktree, cwd);
    return checkoutSlot(repo, worktree, cwd, head, required, evidence);
  }
  await copyEvidence(worktree, cwd, evidence, true);
}
