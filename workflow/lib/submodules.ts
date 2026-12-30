// Workers borrow local objects, never the source submodule's HEAD, index or ignored outputs.
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { mustRun, runCommand } from "./exec.ts";

const exists = (path: string) => stat(path).then(() => true, error => {
  if (error.code === "ENOENT") return false;
  throw error;
});

// Apple Git 2.39 lacks --no-lazy-fetch. Restrict local probes even when it ignores GIT_NO_LAZY_FETCH.
const localGit = ["GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=" +
  ((process.env.GIT_ALLOW_PROTOCOL ?? "file").split(":").includes("file") ? "file" : ""), "git"];

const git = (cwd: string, ...args: string[]) =>
  mustRun("env", [...localGit, "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, timeoutMs: 120_000, maxOutput: Infinity });

async function cloneFiles(source: string, dest: string, sha: string) {
  if (await git(source, "rev-parse", "HEAD") !== sha ||
      await git(source, "status", "--porcelain", "--ignored", "-uall", "--ignore-submodules=none") ||
      /^(S |H 160000 )/m.test(await git(source, "ls-files", "-t", "--stage"))) return false;
  const files = (await readdir(source)).filter(f => f !== ".git");
  const flags = process.platform === "darwin" ? ["-ac"] : ["-a", "--reflink=always"];
  return files.length > 0 && (await runCommand("cp", [...flags, "--", ...files, dest],
    { cwd: source, timeoutMs: 120_000 })).code === 0;
}

export class DirtyModule extends Error {}

export async function prepareModules(run: string, worker: string, required: readonly string[], repo: string) {
  const entries = (await git(worker, "ls-files", "--stage", "-z")).split("\0");
  const needed = new Set(required);
  for (const entry of entries) {
    if (!entry.startsWith("160000 ")) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    const sha = entry.split(" ")[1];
    const dest = join(worker, path);
    const requested = needed.delete(path);
    if (await exists(join(dest, ".git"))) {
      if (await git(dest, "rev-parse", "HEAD") !== sha || await git(dest, "status", "--porcelain", "-uall", "--ignore-submodules=none"))
        throw new DirtyModule("Cached submodule changed: " + path);
      continue;
    }
    const sources = new Set([join(run, path), join(repo, path)]);
    const cache = await git(repo, "rev-parse", "--path-format=absolute", "--git-path", "modules/" + path);
    let local: string | undefined;
    for (const candidate of [...sources, cache]) {
      if (!await exists(join(candidate, candidate === cache ? "HEAD" : ".git"))) continue;
      if ((await runCommand("env", [...localGit, "-C", candidate, "cat-file", "-e", sha + "^{commit}"],
        { cwd: run, timeoutMs: 30_000 })).code === 0) {
        local = candidate;
        break;
      }
    }
    if (local) {
      await git(worker, "clone", "--local", "--shared", "--no-checkout", "--", local, dest);
      await git(dest, "update-ref", "--no-deref", "HEAD", sha);
      await git(dest, "read-tree", sha);
      if (local === cache || !await cloneFiles(local, dest, sha)) await git(dest, "reset", "--hard", sha);
    } else if (requested) {
      await mustRun("git", ["-c", "core.hooksPath=/dev/null", "--literal-pathspecs", "submodule", "update",
        "--init", "--checkout", "--depth", "1", "--", path], { cwd: worker, timeoutMs: 120_000 });
    } else continue;
    if (await git(dest, "rev-parse", "HEAD") !== sha ||
        await git(dest, "status", "--porcelain", "-uall", "--ignore-submodules=none")) {
      throw new Error("Submodule checkout mismatch: " + path);
    }
  }
  if (needed.size) throw new Error("Unknown required submodules: " + [...needed].join(", "));
}

// Reject additions, removals and type changes. Only an existing pointer can be normalized.
export async function changedLinks(cwd: string, head: string, tree?: string) {
  const diff = (await git(cwd, "diff", "--raw", "-z", "--no-renames", tree ? "--ignore-submodules=none" : "--ignore-submodules=untracked", head, ...(tree ? [tree] : []), "--")).split("\0");
  const links: string[] = [];
  for (let i = 0; i < diff.length - 1; i += 2) {
    const modes = diff[i].slice(1, 14);
    if (diff[i + 1] === ".gitmodules") return null;
    if (modes === "160000 160000") links.push(diff[i + 1]);
    else if (modes.includes("160000")) return null;
  }
  return links;
}

// A pre-fix journal may include an incidental gitlink bump. Compute the corrected tree
// without touching the run index or checking out another revision of the submodule.
export async function pinnedTree(cwd: string, head: string, tree: string) {
  const paths = await changedLinks(cwd, head, tree);
  if (!paths) return null;
  const staged = await git(cwd, "write-tree");
  const base = await git(cwd, "rev-parse", head + "^{tree}");
  if (!paths.length && staged === tree) {
    if (await git(cwd, "diff", "--name-only", "--ignore-submodules=untracked", "-z") ||
        await git(cwd, "ls-files", "--others", "--exclude-standard", "-z")) return null;
    return tree;
  }
  for (const path of paths) {
    const source = join(cwd, path);
    if (!await exists(join(source, ".git")) ||
        await git(source, "rev-parse", "HEAD") !== await git(cwd, "rev-parse", head + ":" + path) ||
        await git(source, "status", "--porcelain", "--ignore-submodules=none")) return null;
  }
  // Also check interrupted gates where the index was already reset to the base.
  const tmp = await mkdtemp(join(cwd, ".ralph", "pins-"));
  try {
    const index = ["GIT_INDEX_FILE=" + join(tmp, "index"), "git", "--literal-pathspecs"];
    const opts = { cwd, timeoutMs: 60_000 };
    await mustRun("env", [...index, "read-tree", tree], opts);
    if (paths.length) await mustRun("env", [...index, "restore", "--staged", "--source=" + head, "--", ...paths], opts);
    const pinned = await mustRun("env", [...index, "write-tree"], opts);
    if (pinned === base || ![base, tree, pinned].includes(staged)) return null;
    if (await mustRun("env", [...index, "diff", "--name-only", "--ignore-submodules=untracked", "-z"], opts) ||
        await mustRun("env", [...index, "ls-files", "--others", "--exclude-standard", "-z"], opts)) return null;
    return pinned;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
