// Ralph v3 only. The time-based hints never establish equality.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, constants, lstat, readdir, readlink } from "node:fs/promises";
import { bytes, fields, readGit } from "./capture.ts";
import { IGNORED_LIST_MAX, IGNORED_SCAN_MAX } from "./git.ts";
import { overlapsRecord } from "./records.ts";

const internal = (path: string) => /^(?:\.git|\.ralph|\.codegraph)(?:\/|$)/.test(path);
const absolute = (cwd: string, path: string) => Buffer.concat([Buffer.from(cwd + "/"), bytes(path)]);
const under = (path: string, root: string) => path === root || path.startsWith(root + "/");
const ignored = ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"];

export const display = (path: string) => {
  const raw = bytes(path);
  const text = raw.toString();
  return Buffer.from(text).equals(raw) ? JSON.stringify(text) : `path bytes (hex) ${raw.toString("hex")}`;
};

export const ignoredHints = async (cwd: string, since?: number, records: readonly string[] = []) => {
  const lines: string[] = [];
  let partial = false;
  if (since === undefined || !Number.isFinite(since)) {
    lines.push("Missing ignoredSince. Ignored changes could not be dated.");
  } else {
    try {
      const roots = fields((await readGit(cwd, [...ignored, "--directory"])).bytes);
      const pending = roots.map(root => root.replace(/\/$/, "")).filter(path => !internal(path));
      const seen = new Set<string>();
      while (pending.length) {
        const path = pending.pop()!;
        if (seen.has(path)) continue;
        seen.add(path);
        if (seen.size > IGNORED_SCAN_MAX || lines.length >= IGNORED_LIST_MAX) {
          partial = true;
          break;
        }
        try {
          const file = absolute(cwd, path);
          const info = await lstat(file);
          if (info.isDirectory()) {
            for (const name of await readdir(file, { encoding: "buffer" })) {
              pending.push(path + "/" + name.toString("latin1"));
            }
          } else {
            if (info.isFile()) await access(file, constants.R_OK);
            if (info.mtimeMs > since) lines.push("- " + display(path));
          }
        } catch {
          partial = true;
          lines.push("- Unreadable " + display(path));
        }
      }
    } catch {
      partial = true;
    }
  }
  if (partial) lines.push("Warning: incomplete ignored-file enumeration.");
  lines.push("Timestamp hints only. An empty list does not establish absence. Inspect spec outputs and records " +
    JSON.stringify(records) + " directly in the checkout and run git ls-files --others --ignored --exclude-standard -z.");
  return lines.join("\n");
};

export const normalizeCachePaths = (paths: readonly string[] = []) => {
  const normalized = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/").filter(part => part && part !== ".");
    if (!parts.length || path.startsWith("/") || parts.includes("..") || /^[A-Za-z]:/.test(parts[0])
      || /[\\\0*?\[\]{}]/.test(path) || !path.isWellFormed()) throw new Error("Invalid reviewCachePaths entry");
    normalized.add(parts.join("/"));
  }
  return [...normalized].sort();
};

type Options = {
  reviewCachePaths?: readonly string[];
  records?: readonly string[];
  outputs?: readonly string[];
  signal?: AbortSignal;
};

/** Null means full review. Pass the shared prepare deadline when other captures share the budget. */
export const ignoredDigest = async (cwd: string, options: Options = {}) => {
  const deadline = AbortSignal.timeout(60_000);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  try {
    signal.throwIfAborted();
    const declaration = normalizeCachePaths(options.reviewCachePaths);
    const outputs = normalizeCachePaths(options.outputs);
    const protectedPaths = [...(options.records ?? []), ...outputs];
    if (protectedPaths.some(internal)) return null;
    const git = async (args: string[], stdin?: Buffer) =>
      fields((await readGit(cwd, args, { signal, stdin })).bytes).filter(path => !internal(path));
    const visiblePaths = await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    const visible = new Set(visiblePaths);
    const directories: string[] = [];
    const files = new Set<string>();
    const candidates = new Map(declaration.map(path => [Buffer.from(path).toString("latin1"), path]));
    const exclusions: string[] = [];
    // Git may silently omit a subtree. Account for every leaf independently, including pre-existing files.
    const walk = async (parent: string): Promise<void> => {
      const entries = await readdir(absolute(cwd, parent), { encoding: "buffer", withFileTypes: true });
      for (const entry of entries) {
        signal.throwIfAborted();
        const path = (parent ? parent + "/" : "") + entry.name.toString("latin1");
        if (internal(path)) continue;
        // Validate at the directory entry so neither the root nor an ancestor can be a link.
        const cache = candidates.get(path);
        if (cache && (entry.isFile() || entry.isDirectory())
          && !protectedPaths.some(pattern => overlapsRecord(cache, pattern))
          && !visiblePaths.some(file => under(file, path))
          && (await git(["check-ignore", "--no-index", "-z", "--stdin"], bytes("./" + path + "\0"))).length) {
          exclusions.push(cache);
          continue;
        }
        // Even a tracked link only covers the target name, not the output behind it.
        if (entry.isSymbolicLink()) {
          const link = bytes(path).toString();
          if (outputs.includes(link) || protectedPaths.some(pattern => overlapsRecord(link, pattern, true))) {
            throw new Error("Uncovered output through symlink");
          }
        }
        if (entry.isDirectory()) {
          directories.push(path);
          await walk(path);
        } else if (!visible.has(path)) files.add(path);
      }
    };
    await walk("");
    exclusions.sort();
    // ls-files --ignored descends into excluded directories even with negative pathspecs.
    // In that case ask Git about each non-visible leaf alongside the directory checks.
    const paths = exclusions.length ? [...directories, ...files] : directories;
    const listed = new Set(exclusions.length ? [] : await git(ignored));
    const dirs = new Set<string>();
    if (paths.length) {
      const stdin = bytes("./" + paths.join("\0./") + "\0");
      for (const match of await git(["check-ignore", "--no-index", "-z", "--stdin"], stdin)) {
        const path = match.slice(2);
        if (files.has(path)) listed.add(path);
        else dirs.add(path);
      }
    }
    if (listed.size !== files.size || [...files].some(path => !listed.has(path))) return null;
    const hash = createHash("sha256");
    for (const path of [...files, ...dirs].sort()) {
      signal.throwIfAborted();
      const file = absolute(cwd, path);
      const info = await lstat(file);
      const directory = dirs.has(path);
      if (directory ? !info.isDirectory() : !info.isFile() && !info.isSymbolicLink()) return null;
      const target = info.isSymbolicLink() ? await readlink(file, { encoding: "buffer" }) : null;
      const size = directory ? 0 : target?.length ?? info.size;
      hash.update(`${path.length}:`).update(bytes(path)).update(`:${info.mode}:${size}:`);
      if (target) hash.update(target);
      else if (!directory) {
        let count = 0;
        for await (const chunk of createReadStream(file, { signal })) {
          count += chunk.length;
          hash.update(chunk);
        }
        if (count !== size) return null;
      }
    }
    signal.throwIfAborted();
    return { digest: hash.digest("hex"), declaration, exclusions };
  } catch {
    return null;
  }
};
