// Files out of git that tasks write as their output (records, drafts), named by the dispatcher as
// patterns. Git puts the code back when a cycle's work is discarded; these are saved before each task
// and put back the same way, so a discarded cycle leaves no record that HEAD's code does not back.
import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Larger files (logs, captures) are not saved; a discarded cycle leaves them as they are. */
export const RECORD_MAX_BYTES = 10_000_000;
const MAX_PATTERNS = 20;
const SCAN_MAX = 100_000;

/** Why these patterns cannot be used, or undefined when they can. */
export const patternsProblem = (patterns: ReadonlyArray<string>) => {
  if (patterns.length > MAX_PATTERNS) return `records: at most ${MAX_PATTERNS} patterns`;
  for (const pattern of patterns) {
    if (pattern.length === 0 || pattern.length > 200) return `records: "${pattern}" must be 1 to 200 characters`;
    const segments = pattern.split("/");
    if (pattern.startsWith("/") || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      return `records: "${pattern}" must be a path relative to the checkout root, without empty, "." or ".." parts`;
    }
    if (segments[0] === ".ralph" || segments[0] === ".git") return `records: "${pattern}" may not name .ralph/ or .git/`;
  }
  return undefined;
};

const nameRegex = (segment: string) =>
  new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);

/** Files under `cwd` matching any pattern: `*` and `?` within a name, `**` for any number of folders. */
export const matchRecords = async (cwd: string, patterns: ReadonlyArray<string>) => {
  const found = new Set<string>();
  let visited = 0;
  const entriesOf = async (rel: string) => {
    visited++;
    return visited > SCAN_MAX ? [] : await readdir(join(cwd, rel), { withFileTypes: true }).catch(() => []);
  };
  const visit = async (segments: ReadonlyArray<string>, rel: string, index: number): Promise<void> => {
    if (index === segments.length) {
      const info = await lstat(join(cwd, rel)).catch(() => undefined);
      if (info?.isFile()) found.add(rel);
      return;
    }
    const segment = segments[index]!;
    const child = (name: string) => (rel ? `${rel}/${name}` : name);
    if (!/[*?]/.test(segment)) return visit(segments, child(segment), index + 1);
    const entries = await entriesOf(rel || ".");
    if (segment === "**") {
      const last = index === segments.length - 1;
      if (!last) await visit(segments, rel, index + 1);
      for (const entry of entries) {
        if (entry.isDirectory()) await visit(segments, child(entry.name), index);
        else if (last && entry.isFile()) found.add(child(entry.name));
      }
      return;
    }
    const regex = nameRegex(segment);
    for (const entry of entries) if (regex.test(entry.name)) await visit(segments, child(entry.name), index + 1);
  };
  for (const pattern of patterns) await visit(pattern.split("/"), "", 0);
  return [...found].sort();
};

interface Manifest {
  readonly patterns: ReadonlyArray<string>;
  /** Saved under `files/`. */
  readonly files: ReadonlyArray<string>;
  /** Matched but over RECORD_MAX_BYTES: not saved. */
  readonly large: ReadonlyArray<string>;
}

/** Save the records as they are now into `dir`, replacing an earlier save. No patterns saves nothing. */
export const saveRecords = async (cwd: string, patterns: ReadonlyArray<string>, dir: string) => {
  await rm(dir, { recursive: true, force: true });
  if (patterns.length === 0) return { saved: 0, large: [] as string[] };
  const files: string[] = [];
  const large: string[] = [];
  for (const path of await matchRecords(cwd, patterns)) {
    const info = await lstat(join(cwd, path));
    if (info.size > RECORD_MAX_BYTES) {
      large.push(path);
      continue;
    }
    await mkdir(dirname(join(dir, "files", path)), { recursive: true });
    await copyFile(join(cwd, path), join(dir, "files", path));
    files.push(path);
  }
  const manifest: Manifest = { patterns, files, large };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  return { saved: files.length, large };
};

/**
 * Put the records back as `saveRecords` left them: records made since are removed, changed or removed
 * ones come back. Large records that existed are left as they are. Without a save, nothing changes.
 */
export const restoreRecords = async (cwd: string, dir: string) => {
  const text = await readFile(join(dir, "manifest.json"), "utf8").catch(() => undefined);
  if (text === undefined) return { removed: [] as string[], restored: [] as string[], large: [] as string[] };
  const manifest = JSON.parse(text) as Manifest;
  const before = new Set([...manifest.files, ...manifest.large]);
  const removed: string[] = [];
  for (const path of await matchRecords(cwd, manifest.patterns)) {
    if (before.has(path)) continue;
    await rm(join(cwd, path), { force: true });
    removed.push(path);
  }
  const restored: string[] = [];
  for (const path of manifest.files) {
    const saved = await readFile(join(dir, "files", path));
    const current = await readFile(join(cwd, path)).catch(() => undefined);
    if (current?.equals(saved)) continue;
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), saved);
    restored.push(path);
  }
  return { removed, restored, large: [...manifest.large] };
};

// A cache may contain a future record even when no file matches yet.
export const overlapsRecord = (path: string, pattern: string, descendantsOnly = false) => {
  const parts = path.split("/");
  const segments = pattern.split("/");
  for (let i = 0; i < Math.min(parts.length, segments.length); i++) {
    if (segments[i] === "**") return true;
    if (!nameRegex(segments[i]).test(parts[i])) return false;
  }
  return !descendantsOnly || parts.length < segments.length;
};
