// Optional Ralph v3 checkout evidence. Keep Git paths as reversible byte strings
// (latin1) for map keys, and use the original bytes for Git and the filesystem.
import { spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { copyFile, lstat, mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import { join } from "node:path";

type Options = { stdin?: Buffer; env?: NodeJS.ProcessEnv; maxBytes?: number; signal?: AbortSignal };

export const readGit = (cwd: string, args: string[], options: Options = {}) =>
  new Promise<{ bytes: Buffer; overflow: boolean }>((resolve, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false", ...args], {
      cwd,
      env: { ...process.env, ...options.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
      signal: options.signal,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let failure: Error | undefined;
    const failed = (error: Error) => { failure = error; };
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.stderr.on("error", failed);
    // Git can warn about inaccessible paths and still exit successfully.
    child.stderr.on("data", () => failed(new Error(`git ${args[0]} reported a diagnostic`)));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > (options.maxBytes ?? Infinity)) overflow = true;
      else chunks.push(chunk);
    });
    child.on("close", (code) => {
      const noMatch = args[0] === "check-ignore" && code === 1;
      if (failure || (code !== 0 && !noMatch)) reject(failure ?? new Error(`git ${args[0]} exited ${code}`));
      else resolve({ bytes: overflow ? Buffer.alloc(0) : Buffer.concat(chunks), overflow });
    });
    child.stdin.end(options.stdin);
  });

export const bytes = (value: string) => Buffer.from(value, "latin1");
export const fields = (output: Buffer) => {
  const parts = output.toString("latin1").split("\0");
  if (parts.pop() !== "") throw new Error("Incomplete Git output");
  return parts;
};

type Git = (args: string[], stdin?: Buffer) => Promise<Buffer>;
const reader = (cwd: string, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Git =>
  async (args, stdin) => (await readGit(cwd, args, { stdin, env, signal })).bytes;

const untracked = async (git: Git) =>
  fields(await git(["ls-files", "--others", "--exclude-standard", "-z"])).sort();

const live = async (cwd: string, path: string, signal?: AbortSignal) => {
  const file = Buffer.concat([Buffer.from(cwd + "/"), bytes(path)]);
  const stat = await lstat(file);
  if (stat.isSymbolicLink()) return { mode: "120000", data: await readlink(file, { encoding: "buffer" }) };
  if (!stat.isFile()) throw new Error("Unsupported file type");
  return { mode: stat.mode & 0o100 ? "100755" : "100644", data: await readFile(file, { signal }) };
};

const addToHash = (hash: Hash, path: string, mode: string, data: Buffer) => {
  hash.update(`${path.length}:`).update(bytes(path));
  hash.update(`${mode === "120000" ? "link" : "file"}:${mode}:${data.length}:`);
  hash.update(createHash("sha256").update(data).digest());
};

export const untrackedHash = async (cwd: string, signal?: AbortSignal) => {
  const hash = createHash("sha256");
  for (const path of await untracked(reader(cwd, signal))) {
    const { mode, data } = await live(cwd, path, signal);
    addToHash(hash, path, mode, data);
  }
  return hash.digest("hex");
};

const changes = async (git: Git, ...revisions: string[]) => {
  const args = [
    "diff", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=none", ...revisions,
  ];
  const records = fields(await git([...args, "--"]));
  const result = new Map<string, { oldMode: string; oldOid: string; mode: string; oid: string }>();
  for (let i = 0; i < records.length; i += 2) {
    const match = /^:(000000|100644|100755) (000000|100644|100755) ([a-f0-9]+) ([a-f0-9]+) [AMD]$/.exec(records[i]);
    const path = records[i + 1];
    if (!match || !path || result.has(path)) throw new Error("Unsupported Git change");
    const [, oldMode, mode, oldOid, oid] = match;
    result.set(path, { oldMode, oldOid, mode, oid });
  }
  return result;
};

const indexPaths = async (git: Git, base: string) => {
  // Stage zero alone also admits intent-to-add. Check the extended flags.
  const index = (await git(["ls-files", "--stage", "--debug", "-v", "-z"])).toString("latin1");
  const entry = /H (100644|100755|120000|160000) [a-f0-9]+ 0\t([^\0]+)\0(?:[^\n]*\n){4}  size: \d+\tflags: 0\n/y;
  const paths = new Set<string>();
  let hasLinks = false;
  while (entry.lastIndex < index.length) {
    const match = entry.exec(index);
    if (!match) throw new Error("Unsupported index state");
    if (match[1] === "120000" || match[1] === "160000") hasLinks = true;
    else paths.add(match[2]);
  }
  // A staged link missing from disk can disappear from the live diff.
  if (hasLinks) await changes(git, "--cached", base);
  return paths;
};

const checkAttributes = async (git: Git, paths: Set<string>, cwd: string, signal?: AbortSignal) => {
  const fileMode = await git(["config", "--bool", "--default", "true", "--get", "core.filemode"]);
  if (fileMode.toString().trim() !== "true") throw new Error("Git ignores executable changes");
  const input = bytes([...paths].map((path) => path + "\0").join(""));
  const attrs = fields(await git(["check-attr", "-z", "--stdin", "--all"], input));
  for (let i = 0; i < attrs.length; i += 3) {
    if (["filter", "ident", "working-tree-encoding"].includes(attrs[i + 1])
      && attrs[i + 2] !== "unset") throw new Error("Possible working tree conversion");
  }
  // Automatic normalization can hide a CRLF-only change from the raw diff.
  const auto = await git(["config", "--default", "false", "--get", "core.autocrlf"]);
  const files = fields(await git(["ls-files", "--cached", "--others", "--exclude-standard", "--eol", "-z"]));
  for (const row of files) {
    // Forced text still normalizes CRLF when a lone CR makes Git report binary.
    if (/^i\/\S* +w\/-text +attr\/text\s/.test(row)) {
      const path = row.slice(row.indexOf("\t") + 1);
      if ((await live(cwd, path, signal)).data.includes("\r\n")) throw new Error("Ambiguous line endings");
    }
    const match = /^i\/\S* +w\/(?:crlf|mixed) +attr\/(\S*)/.exec(row);
    if (match && (match[1] === "" ? auto.toString().trim() !== "false" : match[1].startsWith("text"))) {
      throw new Error("Ambiguous line endings");
    }
  }
};

const verifyAbsent = async (cwd: string, path: string) => {
  try {
    const stat = await lstat(Buffer.concat([Buffer.from(cwd + "/"), bytes(path)]));
    if (!stat.isDirectory()) throw new Error("Expected an absent file");
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
};

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const privateDirectory = async (git: Git) => {
  const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).subarray(0, -1);
  return mkdtemp(join(new TextDecoder("utf-8", { fatal: true }).decode(gitDir), "ralph-"));
};

// Predict commitAll from the real index, without restoring missing historical review objects.
export const commitTree = async (cwd: string, stagedOnly = false) => {
  const git = reader(cwd);
  const dir = await privateDirectory(git);
  try {
    const path = async (name: string) =>
      (await git(["rev-parse", "--path-format=absolute", "--git-path", name])).subarray(0, -1).toString();
    const index = join(dir, "index");
    await copyFile(await path("index"), index);
    const privateGit = reader(cwd, undefined, {
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: dir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(await path("objects")),
    });
    if (stagedOnly) {
      if ((await privateGit(["diff", "--raw", "-z", "--ignore-submodules=none", "--"])).length
        || (await untracked(privateGit)).length) return null;
    } else {
      await privateGit(["add", "--all", "--no-warn-embedded-repo"]);
    }
    return (await privateGit(["write-tree"])).toString().trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const capture = async (cwd: string, base: string, previous?: string, signal?: AbortSignal) => {
  if (!objectId.test(base) || (previous !== undefined && !objectId.test(previous))) {
    throw new Error("Invalid capture reference");
  }
  const git = reader(cwd, signal);
  const indexed = await indexPaths(git, base);
  const added = new Set(await untracked(git));
  await checkAttributes(git, new Set([...indexed, ...added]), cwd, signal);
  const inventory = await changes(git, base);
  if (previous) {
    for (const [path, { oldMode, oldOid }] of await changes(git, base, previous)) {
      if (inventory.has(path) || added.has(path)) continue;
      if (oldMode === "000000") await verifyAbsent(cwd, path);
      else {
        const { mode, data } = await live(cwd, path, signal);
        if (mode !== oldMode || !data.equals(await git(["cat-file", "blob", oldOid]))) {
          throw new Error("Unverified return to base");
        }
      }
    }
  }

  const dir = await privateDirectory(git);
  try {
    const privateGit = reader(cwd, signal, { GIT_INDEX_FILE: join(dir, "index") });
    await privateGit(["read-tree", base]);
    const deletions: string[] = [];
    const updates: string[] = [];
    const hash = createHash("sha256");
    const expected = new Map<string, { mode: string; oid: string }>();
    // A staged deletion can reappear as an untracked file at the same path.
    const tracked = [...inventory.keys()].filter((path) => !added.has(path));
    for (const path of [...tracked, ...added]) {
      const change = inventory.get(path);
      if (change?.mode === "000000" && !added.has(path)) {
        await verifyAbsent(cwd, path);
        deletions.push(`0 ${change.oid}\t${path}\0`);
        expected.set(path, change);
        continue;
      }
      const { mode, data } = await live(cwd, path, signal);
      if (mode === "120000" || (!added.has(path) && (!indexed.has(path) || mode !== change?.mode))) {
        throw new Error("Unsupported live entry");
      }
      const oid = (await privateGit(["hash-object", "-w", "--no-filters", "--stdin"], data)).toString().trim();
      if (added.has(path)) addToHash(hash, path, mode, data);
      if (mode === change?.oldMode && oid === change.oldOid) {
        if (!data.equals(await git(["cat-file", "blob", oid]))) throw new Error("Base blob mismatch");
        continue;
      }
      updates.push(`${mode} ${oid}\t${path}\0`);
      expected.set(path, { mode, oid });
    }
    await privateGit(["update-index", "-z", "--index-info"], bytes([...deletions, ...updates].join("")));
    const tree = (await privateGit(["write-tree"])).toString().trim();
    const actual = await changes(git, base, tree);
    if (actual.size !== expected.size) throw new Error("Tree inventory mismatch");
    for (const [path, { mode, oid }] of expected) {
      const entry = actual.get(path);
      if (entry?.mode !== mode || entry.oid !== oid) throw new Error("Tree entry mismatch");
      if (mode !== "000000") {
        const file = await live(cwd, path, signal);
        if (file.mode !== mode || !file.data.equals(await git(["cat-file", "blob", oid]))) {
          throw new Error("Tree content mismatch");
        }
      }
    }
    return { tree, untrackedHash: hash.digest("hex") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export const captureTree = (cwd: string, base: string, previous?: string, signal?: AbortSignal) =>
  capture(cwd, base, previous, signal).catch(() => null);

const artifactLimit = 60_000;

const compareTrees = async (cwd: string, from: string, to: string, signal?: AbortSignal) => {
  const env = { GIT_NO_REPLACE_OBJECTS: "1" };
  const git = reader(cwd, signal, env);
  for (const tree of new Set([from, to])) {
    if (!objectId.test(tree) || (await git(["cat-file", "-t", tree])).toString() !== "tree\n") {
      throw new Error("Invalid capture tree");
    }
  }
  // Diff skips shared subtrees and read-tree can succeed with missing blobs.
  await git(["rev-list", "--objects", "--quiet", from, to]);
  const artifact: Git = async (args) => {
    // Each UTF-16 unit encodes to at most three UTF-8 bytes.
    const result = await readGit(cwd, args, { signal, env, maxBytes: 3 * artifactLimit });
    if (result.overflow) throw new Error("Comparison artifact exceeds budget");
    return result.bytes;
  };
  const raw = await changes(artifact, from, to);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const inventory = JSON.stringify([...raw].map(([path, entry]) => [decoder.decode(bytes(path)), entry]));
  if (inventory.length > artifactLimit) throw new Error("Inventory exceeds budget");
  if (from === to) return { mode: "incremental" as const, inventory, delta: "", reason: "No verified differences between these states." };

  const patch = await artifact([
    "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--full-index", from, to, "--",
  ]);
  const delta = decoder.decode(patch);
  if (delta.length > artifactLimit) throw new Error("Delta exceeds budget");
  if (!raw.size || !delta || delta.includes("\0")) throw new Error("Missing or binary delta");

  const dir = await privateDirectory(git);
  try {
    const index = reader(cwd, signal, { ...env, GIT_INDEX_FILE: join(dir, "index") });
    await index(["read-tree", from]);
    const apply = ["apply", "--cached", "--whitespace=nowarn"];
    const stats = fields(await index([...apply, "--numstat", "-z", "--apply"], patch));
    for (const row of stats) {
      const match = /^\d+\t\d+\t(.+)$/s.exec(row);
      if (!match || !raw.delete(match[1])) throw new Error("Binary or unexpected patch entry");
    }
    if (raw.size || (await index(["write-tree"])).toString().trim() !== to) {
      throw new Error("Incomplete delta");
    }
    await index([...apply, "--reverse"], patch);
    if ((await index(["write-tree"])).toString().trim() !== from) throw new Error("Irreversible delta");
    return { mode: "incremental" as const, inventory, delta, reason: "Verified text delta." };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export const treeDelta = (cwd: string, from: string, to: string, signal?: AbortSignal) =>
  compareTrees(cwd, from, to, signal).catch((error) => ({
    mode: "full" as const, reason: error instanceof Error ? error.message : "Tree comparison failed",
  }));
