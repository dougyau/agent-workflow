// Files out of git that tasks write as their output (records, drafts), named by the dispatcher as
// patterns. Git puts the code back when a cycle's work is discarded; these are saved before each task
// and put back the same way, so a discarded cycle leaves no record that HEAD's code does not back.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Larger files (logs, captures) are not saved; a discarded cycle leaves them as they are. */
export const RECORD_MAX_BYTES = 10_000_000;
export const MAX_PATTERNS = 20;
const SCAN_MAX = 100_000;

/** Why these patterns cannot be used; empty when they can. */
export const patternsProblems = (patterns: ReadonlyArray<string>): string[] => [
  ...(patterns.length > MAX_PATTERNS ? [`records: ${patterns.length} patterns; use at most ${MAX_PATTERNS}`] : []),
  ...patterns.flatMap((pattern) => {
    if (pattern.length === 0 || pattern.length > 200) return [`records: "${pattern}" must be 1 to 200 characters`];
    const segments = pattern.split("/");
    if (pattern.startsWith("/") || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      return [`records: "${pattern}" must be a path relative to the checkout root, without empty, "." or ".." parts`];
    }
    if (segments[0] === ".ralph" || segments[0] === ".git") return [`records: "${pattern}" may not name .ralph/ or .git/`];
    return [];
  }),
];

const nameRegex = (segment: string) =>
  new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);

// Match a planned file before it exists, with the same segment rules as matchRecords.
export function recordCovers(pattern: string, path: string) {
  const names = path.split("/");
  let offsets = new Set([0]);
  const segments = pattern.split("/");
  for (const [index, segment] of segments.entries()) {
    if (segment === "**") {
      if (index === segments.length - 1) return [...offsets].some(i => i < names.length);
      for (const offset of offsets) if (offset < names.length - 1) offsets.add(offset + 1);
    } else {
      const match = nameRegex(segment);
      offsets = new Set([...offsets].filter(i => i < names.length && match.test(names[i])).map(i => i + 1));
    }
  }
  return offsets.has(names.length);
}

/** Files under `cwd` matching any pattern: `*` and `?` within a name, `**` for any number of folders. */
export const matchRecords = async (cwd: string, patterns: ReadonlyArray<string>) => {
  const found = new Set<string>();
  let visited = 0;
  const entriesOf = async (rel: string) => {
    visited++;
    const entries = visited > SCAN_MAX ? [] : await readdir(join(cwd, rel), { withFileTypes: true }).catch(() => []);
    // Root wildcards must not capture or restore Ralph's own snapshots or Git metadata.
    return rel ? entries : entries.filter(entry => entry.name !== ".ralph" && entry.name !== ".git");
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
    const entries = await entriesOf(rel);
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

// A repair can change only ignored deliverables, leaving the Git commit unchanged.
export async function reviewState(cwd: string, head: string, patterns: readonly string[]) {
  const hash = createHash("sha256").update(head);
  for (const path of await matchRecords(cwd, patterns)) {
    const file = createHash("sha256");
    for await (const chunk of createReadStream(join(cwd, path))) file.update(chunk);
    hash.update(path).update("\0").update(file.digest());
  }
  return hash.digest("hex");
}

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
