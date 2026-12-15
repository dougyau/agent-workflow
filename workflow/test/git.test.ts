// Run: node --test workflow/test/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { captureTree, readGit, treeDelta, untrackedHash } from "../lib/capture.ts";
import { ignoredDigest, ignoredHints, normalizeCachePaths } from "../lib/ignored.ts";
import { runShell } from "../lib/exec.ts";
import {
  commitAll,
  fingerprint,
  groupPaths,
  headSha,
  IGNORED_CHANGED_MAX,
  IGNORED_LIST_MAX,
  ignoredChanges,
  ralphBase,
  resetToHead,
  status,
  uncommitTo,
  useWorktree,
} from "../lib/git.ts";

// Keep repositories and their sibling worktrees under one real path, including on macOS.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ralph-git-test-")));
after(() => rmSync(scratch, { recursive: true, force: true }));

let bytePathSkip: string | undefined;
try {
  writeFileSync(Buffer.concat([Buffer.from(scratch + "/"), Buffer.of(0xff)]), "");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EILSEQ") throw error;
  bytePathSkip = "Temporary filesystem rejects filenames containing byte 0xff";
}

const repo = () => {
  const dir = mkdtempSync(join(scratch, "repo-"));
  execFileSync("git", ["init", "--quiet", dir]);
  writeFileSync(join(dir, ".gitignore"), ".investigations/\ntarget/\n.ralph/\n*.log\n");
  return dir;
};

const gitIn = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });

const branchOf = (dir: string) =>
  execFileSync("git", ["symbolic-ref", "HEAD"], { cwd: dir, encoding: "utf8" }).trim().replace(/^refs\/heads\//, "");

const write = (dir: string, path: string, mtime?: Date) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), "x");
  if (mtime) utimesSync(join(dir, path), mtime, mtime);
};

test("ignoredChanges lists the ignored files changed since a time, not older ones or the run's state", async () => {
  const dir = repo();
  const before = new Date(Date.now() - 3_600_000);
  write(dir, ".investigations/old/report.md", before);
  const since = Date.now() - 60_000;
  write(dir, ".investigations/test-audit/budget/SUMMARY.md");
  write(dir, ".investigations/docker/README.md");
  write(dir, "gate.log");
  write(dir, ".ralph/spec.backlog.json");
  write(dir, "tracked-but-new.md");

  assert.deepEqual(await ignoredChanges(dir, since), [
    "- .investigations/docker/README.md",
    "- .investigations/test-audit/budget/SUMMARY.md",
    "- gate.log",
  ]);
});

test("ignoredChanges sums up an ignored folder with more changed files than it lists", async () => {
  const dir = repo();
  const since = Date.now() - 60_000;
  for (let index = 0; index <= IGNORED_CHANGED_MAX; index++) write(dir, `target/debug/deps/f${index}.o`);
  write(dir, ".investigations/records.md");

  assert.deepEqual(await ignoredChanges(dir, since), [
    "- .investigations/records.md",
    `- target/ (more than ${IGNORED_CHANGED_MAX} changed files, not listed)`,
  ]);
});

test("groupPaths keeps short lists and groups long ones by the deepest folders that fit", () => {
  assert.deepEqual(groupPaths(["a/x.md", "a/y.md"]), ["- a/x.md", "- a/y.md"]);
  const lanes = ["default", "gpu"].flatMap((lane) =>
    Array.from({ length: 60 }, (_, index) => `.inv/budget/${lane}/p${index}.xml`),
  );
  assert.deepEqual(groupPaths([".inv/docker/README.md", ...lanes, ".inv/tools/sum.mjs"]), [
    "- .inv/docker/README.md",
    "- .inv/budget/default/ (60 changed files)",
    "- .inv/budget/gpu/ (60 changed files)",
    "- .inv/tools/sum.mjs",
  ]);
  const flat = Array.from({ length: IGNORED_LIST_MAX + 1 }, (_, index) => `out/f${index}`);
  assert.deepEqual(groupPaths(flat), [`- out/ (${IGNORED_LIST_MAX + 1} changed files)`]);
});

test("ignoredChanges is empty when nothing ignored changed", async () => {
  const dir = repo();
  write(dir, ".investigations/old.md", new Date(Date.now() - 3_600_000));
  assert.deepEqual(await ignoredChanges(dir, Date.now() - 60_000), []);
});

const committed = () => {
  const dir = repo();
  const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "init");
  return { dir, run };
};

test("useWorktree takes a clean linked worktree on a branch, and its HEAD as the base", async () => {
  const { dir, run } = committed();
  const path = join(dir, "..", `${dir.split("/").pop()}-wt`);
  run("worktree", "add", "--quiet", "-b", "feat/x", path);
  const head = run("rev-parse", "HEAD");
  assert.deepEqual(await useWorktree({ repo: dir, path }), { path, branch: "feat/x", baseSha: head });

  writeFileSync(join(path, "new.txt"), "x");
  await assert.rejects(useWorktree({ repo: dir, path }), /uncommitted changes/);
});

test("useWorktree refuses the main checkout, a detached HEAD and another repository", async () => {
  const { dir, run } = committed();
  await assert.rejects(useWorktree({ repo: dir, path: dir }), /main checkout/);
  const detached = join(dir, "..", `${dir.split("/").pop()}-detached`);
  run("worktree", "add", "--quiet", "--detach", detached);
  await assert.rejects(useWorktree({ repo: dir, path: detached }), /detached HEAD/);
  const other = committed();
  await assert.rejects(useWorktree({ repo: other.dir, path: detached }), /not a worktree of/);
  await assert.rejects(useWorktree({ repo: dir, path: join(dir, "missing") }), /does not exist/);
});


test("fingerprint sees a change to any untracked file, however long the file list", async () => {
  const dir = repo();
  gitIn(dir, "add", ".gitignore");
  gitIn(dir, "commit", "--quiet", "-m", "base");
  // Over 8000 characters of paths: the first file sorts first, where a cut output would drop it.
  for (let index = 0; index < 400; index++) write(dir, `untracked/${String(index).padStart(3, "0")}-${"n".repeat(20)}.txt`);
  const before = await fingerprint(dir);
  writeFileSync(join(dir, `untracked/000-${"n".repeat(20)}.txt`), "changed");
  assert.notEqual(await fingerprint(dir), before);
});

test("an agent's commits become staged changes, and a reset to the cycle's start drops them", async () => {
  const dir = repo();
  gitIn(dir, "add", ".gitignore");
  gitIn(dir, "commit", "--quiet", "-m", "base");
  const start = await headSha(dir);
  write(dir, "work.txt");
  gitIn(dir, "add", "work.txt");
  gitIn(dir, "commit", "--quiet", "-m", "agent");

  await uncommitTo(dir, branchOf(dir), start);
  assert.equal(await headSha(dir), start);
  assert.match(await status(dir), /work\.txt/);
  await uncommitTo(dir, branchOf(dir), start); // nothing moved: no change

  gitIn(dir, "commit", "--quiet", "-m", "agent again");
  const branch = branchOf(dir);
  gitIn(dir, "switch", "--quiet", "-c", "elsewhere");
  await assert.rejects(resetToHead(dir, branch, start), /on elsewhere, not the run's branch/);
  // A tag named like the branch must not make another branch pass for it.
  gitIn(dir, "switch", "--quiet", "-c", `heads/${branch}`);
  gitIn(dir, "switch", "--quiet", branch);
  gitIn(dir, "tag", branch);
  gitIn(dir, "switch", "--quiet", `heads/${branch}`);
  await assert.rejects(resetToHead(dir, branch, start), /not the run's branch/);
  gitIn(dir, "switch", "--quiet", branch);
  await resetToHead(dir, branchOf(dir), start);
  assert.equal(await headSha(dir), start);
  assert.equal(await status(dir), "");
  assert.equal(await commitAll(dir, branchOf(dir), "nothing"), start);
});

test("a timed-out command also ends what it started in the background", async () => {
  const result = await runShell("sleep 5 & wait", { cwd: tmpdir(), timeoutMs: 200 });
  assert.equal(result.timedOut, true);
  assert.ok(result.ms < 2000, `took ${result.ms} ms`);
});

test("a timed-out command leaves nothing behind that ignores SIGTERM and writes later", async () => {
  const marker = join(scratch, "late");
  await runShell(`(trap '' TERM; sleep 0.5; touch late) >/dev/null 2>&1 & wait`, { cwd: scratch, timeoutMs: 200 });
  await new Promise((done) => setTimeout(done, 900));
  assert.equal(existsSync(marker), false);
});

test("ralphBase finds where ralph's commits for a spec began, past commits that are not its own", async () => {
  const dir = repo();
  gitIn(dir, "add", ".gitignore");
  gitIn(dir, "commit", "--quiet", "-m", "base");
  assert.equal(await ralphBase(dir, "s"), undefined);
  const base = await headSha(dir);
  for (const [file, message] of [["a", "ralph(s): a Add a"], ["x", "someone else"], ["b", "ralph(s): b Add b"], ["c", "ralph(other): c"]]) {
    write(dir, file);
    gitIn(dir, "add", file);
    gitIn(dir, "commit", "--quiet", "-m", message);
  }
  assert.equal(await ralphBase(dir, "s"), base);

  const sha256 = mkdtempSync(join(scratch, "sha256-"));
  execFileSync("git", ["init", "--quiet", "--object-format=sha256", sha256]);
  write(sha256, "a");
  gitIn(sha256, "add", "a");
  gitIn(sha256, "commit", "--quiet", "-m", "base");
  const base256 = await headSha(sha256);
  write(sha256, "b");
  gitIn(sha256, "add", "b");
  gitIn(sha256, "commit", "--quiet", "-m", "ralph(s): b Add b");
  assert.equal(await ralphBase(sha256, "s"), base256);
});

test("readGit keeps raw bytes and child-local input and reports overflow without returning a prefix", async () => {
  const dir = repo();
  const stdin = Buffer.from([32, 255, 0, 10, 32]);
  const env = { GIT_INDEX_FILE: join(dir, ".git", "other") };
  const original = process.env.GIT_INDEX_FILE;
  await readGit(dir, ["add", ".gitignore"], { env });
  assert.equal(existsSync(join(dir, ".git", "index")), false);
  assert.equal(process.env.GIT_INDEX_FILE, original);
  const oid = (await readGit(dir, ["hash-object", "-w", "--stdin"], { stdin })).bytes.toString().trim();
  const args = ["cat-file", "blob", oid];
  assert.deepEqual(await readGit(dir, args, { maxBytes: 5 }), { bytes: stdin, overflow: false });
  assert.deepEqual(await readGit(dir, args, { maxBytes: 4 }), { bytes: Buffer.alloc(0), overflow: true });
});

const baseRepo = () => {
  const dir = repo();
  writeFileSync(join(dir, "tracked"), "first\nmiddle\nlast\n");
  write(dir, "remove");
  write(dir, "move");
  write(dir, "mode");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-qm", "base");
  return { dir, base: gitIn(dir, "rev-parse", "HEAD").toString().trim() };
};

const snapshot = async (dir: string, before = false) => {
  // The shared fingerprint can refresh index stat data. Keep it outside the byte comparison.
  const digest = before ? await fingerprint(dir) : undefined;
  const gitDir = gitIn(dir, "rev-parse", "--absolute-git-dir").toString().trim();
  return {
    index: readFileSync(join(gitDir, "index")),
    gitFiles: readdirSync(gitDir),
    branch: branchOf(dir),
    head: await headSha(dir),
    refs: gitIn(dir, "show-ref"),
    files: readdirSync(dir).filter((name) => name !== ".git").map((name) => {
      const path = join(dir, name);
      const stat = lstatSync(path);
      return [name, stat.mode, stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)];
    }),
    fingerprint: digest ?? await fingerprint(dir),
  };
};

const inspectTree = (dir: string, tree: string) =>
  Object.fromEntries(gitIn(dir, "ls-tree", "-rz", tree).toString().split("\0").slice(0, -1).map((row) => {
    const [info, path] = row.split("\t");
    const [mode, , oid] = info.split(" ");
    return [path, [mode, gitIn(dir, "cat-file", "blob", oid).toString()]];
  }));

test("independent live trees survive soft reset, partial revert, return to HEAD and concurrent capture", async () => {
  const initial = baseRepo();
  const { base } = initial;
  const dir = join(scratch, "linked");
  gitIn(initial.dir, "worktree", "add", "-qb", "capture", dir);
  const original = {
    ".gitignore": ["100644", ".investigations/\ntarget/\n.ralph/\n*.log\n"],
    tracked: ["100644", "first\nmiddle\nlast\n"],
    remove: ["100644", "x"],
    move: ["100644", "x"],
    mode: ["100644", "x"],
  };
  const copy = join(scratch, "apply");
  gitIn(initial.dir, "worktree", "add", "-q", "--detach", copy, base);
  const check = async (expected: Record<string, string[]>, previous?: string) => {
    const before = await snapshot(dir, true);
    const [one, two] = await Promise.all([captureTree(dir, base, previous), captureTree(dir, base, previous)]);
    assert.ok(one);
    if (previous) {
      const result = await treeDelta(dir, previous, one.tree);
      assert.ok(result.mode === "incremental", result.reason);
      if (previous === one.tree) {
        assert.equal(result.delta, "");
        assert.match(result.reason, /no verified differences/i);
      } else {
        if (expected.remove && expected["forced.log"]) {
          assert.ok((result.delta.match(/^@@ /gm) ?? []).length >= 4);
        }
        execFileSync("git", ["apply", "--index", "--whitespace=nowarn"], { cwd: copy, input: result.delta });
      }
      assert.deepEqual(inspectTree(copy, gitIn(copy, "write-tree").toString().trim()), expected);
      gitIn(copy, "diff", "--exit-code");
    } else {
      gitIn(copy, "read-tree", "--reset", "-u", one.tree);
    }
    assert.deepEqual(await snapshot(dir), before);
    assert.deepEqual(two, one);
    assert.deepEqual(inspectTree(dir, one.tree), expected);
    assert.equal(one.untrackedHash, await untrackedHash(dir));
    return one.tree;
  };

  writeFileSync(join(dir, "tracked"), "staged");
  writeFileSync(join(dir, "forced.log"), "also staged");
  gitIn(dir, "add", "-f", "tracked", "forced.log");
  gitIn(dir, "commit", "-qm", "worker");
  gitIn(dir, "reset", "--soft", base);
  writeFileSync(join(dir, "forced.log"), "live A");
  const middle = "unchanged\n".repeat(10);
  const textA = `FIRST\n${middle}LAST\n`;
  const textB = `first\n${middle}修正 🐈  \n`;
  writeFileSync(join(dir, "tracked"), textA);
  rmSync(join(dir, "remove"));
  renameSync(join(dir, "move"), join(dir, "移動 "));
  chmodSync(join(dir, "mode"), 0o755);
  writeFileSync(join(dir, " new.txt"), "abc ");
  const stateA = {
    ".gitignore": original[".gitignore"],
    tracked: ["100644", textA],
    "forced.log": ["100644", "live A"],
    "移動 ": ["100644", "x"],
    mode: ["100755", "x"],
    " new.txt": ["100644", "abc "],
  };
  const a = await check(stateA);
  writeFileSync(join(dir, "forced.log"), "live B");
  writeFileSync(join(dir, "tracked"), textB);
  write(dir, "remove");
  const b = await check({
    ...stateA, remove: original.remove, tracked: ["100644", textB], "forced.log": ["100644", "live B"],
  }, a);
  gitIn(dir, "restore", "--staged", "--worktree", ".");
  rmSync(join(dir, " new.txt"));
  rmSync(join(dir, "移動 "));
  const c = await check(original, b);
  assert.equal(c, gitIn(dir, "rev-parse", "HEAD^{tree}").toString().trim());
  assert.equal(await check(original, c), c);
});

test("untracked evidence distinguishes mode, link type and every byte of an exact path", async () => {
  const { dir, base } = baseRepo();
  assert.equal(await untrackedHash(dir), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  const path = join(dir, " new.txt");
  writeFileSync(path, "abc");
  const first = await untrackedHash(dir);
  assert.equal(await untrackedHash(dir), first);
  chmodSync(path, 0o755);
  assert.notEqual(await untrackedHash(dir), first);
  chmodSync(path, 0o644);
  writeFileSync(path, "xyz");
  assert.notEqual(await untrackedHash(dir), first);
  rmSync(path);
  writeFileSync(join(dir, "target.log"), "abc");
  symlinkSync("target.log", path);
  assert.notEqual(await untrackedHash(dir), first);
  assert.equal(await captureTree(dir, base), null);
});

test("a previous addition hidden by ignore rules is not a verified deletion", async () => {
  const { dir, base } = baseRepo();
  write(dir, "hidden.log");
  gitIn(dir, "add", "-f", "hidden.log");
  const previous = await captureTree(dir, base);
  assert.ok(previous);
  gitIn(dir, "restore", "--staged", "hidden.log");
  assert.equal(await captureTree(dir, base, previous.tree), null);
  rmSync(join(dir, "hidden.log"));
  assert.ok(await captureTree(dir, base, previous.tree));
});

test("unsupported states discard capture without disturbing the checkout", async (t) => {
  const cases = {
    conflict(dir: string) {
      const oid = gitIn(dir, "rev-parse", "HEAD:tracked").toString().trim();
      execFileSync("git", ["update-index", "--index-info"], {
        cwd: dir, input: `0 ${"0".repeat(oid.length)}\ttracked\n100644 ${oid} 2\ttracked\n100644 ${oid} 3\ttracked\n`,
      });
    },
    symlink(dir: string) { symlinkSync("tracked", join(dir, "link")); },
    submodule(dir: string, base: string) { gitIn(dir, "update-index", "--add", "--cacheinfo", "160000", base, "sub"); },
    filter(dir: string) { writeFileSync(join(dir, ".gitattributes"), "tracked filter=custom\n"); write(dir, "tracked"); },
    conversion(dir: string) {
      gitIn(dir, "config", "core.autocrlf", "input");
      writeFileSync(join(dir, "tracked"), "first\r\nmiddle\r\nlast\r\n");
    },
    intent(dir: string) { write(dir, "intent"); gitIn(dir, "add", "-N", "intent"); },
    skip(dir: string) { gitIn(dir, "update-index", "--skip-worktree", "tracked"); write(dir, "tracked"); },
  };
  for (const [name, setup] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { dir, base } = baseRepo();
      setup(dir, base);
      const before = await snapshot(dir, true);
      assert.equal(await captureTree(dir, base), null);
      assert.deepEqual(await snapshot(dir), before);
    });
  }
});

test("failed reads discard the private index and never produce a placeholder hash", async () => {
  const { dir, base } = baseRepo();
  write(dir, "unreadable");
  const before = await snapshot(dir, true);
  const mode = lstatSync(join(dir, "unreadable")).mode;
  chmodSync(join(dir, "unreadable"), 0);
  try {
    await assert.rejects(untrackedHash(dir), /EACCES/);
    assert.equal(await captureTree(dir, base), null);
  } finally {
    chmodSync(join(dir, "unreadable"), mode);
  }
  assert.deepEqual(await snapshot(dir), before);
});

test("byte paths and a staged deletion reappearing untracked retain exact content and hash order", { skip: bytePathSkip }, async () => {
  const { dir, base } = baseRepo();
  gitIn(dir, "rm", "--cached", "-q", "tracked");
  writeFileSync(join(dir, "tracked"), "replacement");
  write(dir, "before");
  const name = Buffer.from([0xff, 9, 10, 32]);
  const content = Buffer.from([255, 0, 32, 10]);
  writeFileSync(Buffer.concat([Buffer.from(dir + "/"), name]), content);
  const result = await captureTree(dir, base);
  assert.ok(result);
  assert.equal(result.untrackedHash, await untrackedHash(dir));
  assert.equal(gitIn(dir, "show", result.tree + ":tracked").toString(), "replacement");
  const row = gitIn(dir, "ls-tree", "-rz", result.tree).toString("latin1").split("\0")
    .find((line) => line.endsWith("\t" + name.toString("latin1")));
  assert.ok(row);
  assert.deepEqual(gitIn(dir, "cat-file", "blob", row.split("\t")[0].split(" ")[2]), content);
});

const expectFull = (result: Awaited<ReturnType<typeof treeDelta>>) => {
  assert.equal(result.mode, "full");
  assert.ok(result.reason);
  assert.equal("delta" in result, false);
};

test("delta falls back without a prefix on binary, unreadable or missing data", async () => {
  const { dir, base } = baseRepo();
  const a = gitIn(dir, "rev-parse", "HEAD^{tree}").toString().trim();
  writeFileSync(join(dir, "tracked"), "text change\n");
  writeFileSync(join(dir, "z"), Buffer.from([0, 1]));
  const binary = await captureTree(dir, base);
  assert.ok(binary);
  expectFull(await treeDelta(dir, a, binary.tree));
  writeFileSync(join(dir, "z"), Buffer.from([255]));
  const invalid = await captureTree(dir, base);
  assert.ok(invalid);
  expectFull(await treeDelta(dir, a, invalid.tree));
  rmSync(join(dir, "z"));
  const b = await captureTree(dir, base);
  assert.ok(b);
  expectFull(await treeDelta(dir, a, b.tree, AbortSignal.abort()));
  const oid = gitIn(dir, "rev-parse", b.tree + ":tracked").toString().trim();
  rmSync(join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
  gitIn(dir, "cat-file", "-e", b.tree);
  expectFull(await treeDelta(dir, b.tree, a));
  expectFull(await treeDelta(dir, b.tree, b.tree));
});

test("delta budget counts UTF-16 units including the final newline", async () => {
  const { dir, base } = baseRepo();
  const a = gitIn(dir, "rev-parse", "HEAD^{tree}").toString().trim();
  const patch = (tree: string) => gitIn(dir, "diff", "--full-index", a, tree, "--").toString();
  const makeTree = async (padding: number) => {
    writeFileSync(join(dir, "tracked"), "🐈漢" + "x".repeat(padding) + "  \n");
    const capture = await captureTree(dir, base);
    assert.ok(capture);
    return capture.tree;
  };
  const overhead = patch(await makeTree(0)).length;
  for (const size of [59_999, 60_000, 60_001]) {
    const b = await makeTree(size - overhead);
    const expected = patch(b);
    assert.equal(expected.length, size);
    const result = await treeDelta(dir, a, b);
    if (size > 60_000) expectFull(result);
    else {
      assert.ok(result.mode === "incremental", result.reason);
      assert.equal(result.delta, expected);
      assert.ok(result.inventory.length < 60_000);
    }
  }
});

test("serialized inventory has an independent inclusive UTF-16 budget", async () => {
  const { dir } = baseRepo();
  const oid = gitIn(dir, "rev-parse", ":mode").toString().trim();
  const entry = { oldMode: "100644", oldOid: oid, mode: "100755", oid };
  const paths = Array.from({ length: 300 }, (_, i) => "🐈" + String(i).padStart(3, "0"));
  const inventory = () => JSON.stringify(paths.map((path) => [path, entry]));
  const makeTree = (mode: string) => {
    gitIn(dir, "read-tree", "--empty");
    const input = paths.map((path) => `${mode} ${oid}\t${path}\0`).join("");
    execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: dir, input });
    return gitIn(dir, "write-tree").toString().trim();
  };
  const padding = 59_999 - inventory().length;
  for (let i = 0; i < padding; i++) paths[i % paths.length] += "x";
  for (const size of [59_999, 60_000, 60_001]) {
    const a = makeTree(entry.oldMode);
    const b = makeTree(entry.mode);
    assert.equal(inventory().length, size);
    assert.ok(gitIn(dir, "diff", "--full-index", a, b, "--").toString().length < 60_000);
    const result = await treeDelta(dir, a, b);
    if (size > 60_000) expectFull(result);
    else {
      assert.ok(result.mode === "incremental", result.reason);
      assert.equal(result.inventory, inventory());
    }
    paths[0] += "x";
  }
});

test("ignored hints retain exact names independently of capture and old namesakes", async () => {
  const dir = repo();
  writeFileSync(join(dir, ".gitignore"), "*.csv\n");
  const path = join(dir, " report.csv");
  const since = Date.now() - 60_000;
  for (const namesake of [false, true]) {
    if (namesake) write(dir, "report.csv", new Date(1000));
    writeFileSync(path, "abc");
    const before = await ignoredDigest(dir);
    assert.ok(before);
    writeFileSync(path, "xyz");
    const after = await ignoredDigest(dir);
    assert.ok(after);
    assert.notEqual(after.digest, before.digest);
    assert.equal(await ignoredDigest(dir, { signal: AbortSignal.abort() }), null);
    const hints = await ignoredHints(dir, since);
    assert.match(hints, /^- " report.csv"$/m);
    assert.doesNotMatch(hints, /^- "report.csv"$/m);
  }
  if (process.getuid?.() !== 0) {
    chmodSync(path, 0);
    assert.equal(await ignoredDigest(dir), null);
    const hints = await ignoredHints(dir, since, ["*.csv"]);
    assert.match(hints, /" report.csv"/);
    assert.match(hints, /incomplete.*\n.*\*\.csv.*git ls-files/);
  }
});

test("ignored directory and file bytes survive non-UTF8 names and embedded newlines", { skip: bytePathSkip }, async () => {
  const dir = repo();
  const root = Buffer.concat([Buffer.from(dir + "/target/"), Buffer.of(255)]);
  mkdirSync(root, { recursive: true });
  const file = Buffer.concat([root, Buffer.from("/data")]);
  writeFileSync(file, "abc");
  write(dir, "target/a\nb ");
  const hints = await ignoredHints(dir, 0);
  assert.ok(hints.includes(JSON.stringify("target/a\nb ")));
  assert.ok(hints.includes("7461726765742fff2f64617461"));
  const before = await ignoredDigest(dir);
  assert.ok(before);
  writeFileSync(file, "xyz");
  const after = await ignoredDigest(dir);
  assert.ok(after);
  assert.notEqual(after.digest, before.digest);
});

test("global ignored evidence covers old records, directory modes, additions and removals without dates", async () => {
  const dir = repo();
  const records = [".investigations/**"];
  const path = join(dir, ".investigations/other/report");
  write(dir, ".investigations/other/report", new Date(1000));
  const snapshot = async () => {
    const result = await ignoredDigest(dir, { records });
    assert.ok(result);
    return result.digest;
  };
  const initial = await snapshot();
  assert.equal((await ignoredDigest(dir, { reviewCachePaths: [] }))?.digest, initial);
  for (const patterns of [records, []]) {
    assert.match(await ignoredHints(dir, undefined, patterns), /Missing ignoredSince.*\n.*records.*git ls-files.*-z/);
  }
  utimesSync(path, 2, 2);
  assert.equal(await snapshot(), initial);
  writeFileSync(path, "y");
  utimesSync(path, 1, 1);
  assert.notEqual(await snapshot(), initial);
  rmSync(path);
  const empty = await snapshot();
  assert.notEqual(empty, initial);
  const folder = join(dir, ".investigations/other");
  chmodSync(folder, 0o711);
  assert.notEqual(await snapshot(), empty);
  rmSync(folder, { recursive: true });
  assert.notEqual(await snapshot(), empty);
  write(dir, "target/file");
  if (process.getuid?.() !== 0) {
    chmodSync(join(dir, "target"), 0);
    try {
      assert.equal(await ignoredDigest(dir), null);
      assert.match(await ignoredHints(dir, 0), /incomplete ignored-file enumeration/);
    } finally {
      chmodSync(join(dir, "target"), 0o755);
    }
  }
});

test("only declared ignored paths outside records, outputs and Git-visible files can be excluded", async () => {
  const dir = repo();
  const reviewCachePaths = ["target/", "./target", " cache.log"];
  assert.deepEqual(normalizeCachePaths(reviewCachePaths), [" cache.log", "target"]);
  for (const bad of ["", ".", "/tmp", "../target", "x/../target", "C:/target", "a\\b", "t*", "a?", "[ab]"]) {
    assert.throws(() => normalizeCachePaths([bad]));
  }
  write(dir, "target/artifact");
  const link = join(dir, "target/latest");
  symlinkSync("artifact", link);
  write(dir, " cache.log");
  write(dir, "target2/artifact.log");
  const global = await ignoredDigest(dir);
  const cached = await ignoredDigest(dir, { reviewCachePaths });
  assert.ok(global && cached);
  assert.deepEqual(cached.exclusions, [" cache.log", "target"]);
  rmSync(link);
  symlinkSync("next", link);
  writeFileSync(join(dir, "target/artifact"), "new");
  writeFileSync(join(dir, " cache.log"), "new");
  const changed = await ignoredDigest(dir);
  assert.ok(changed);
  assert.notEqual(changed.digest, global.digest);
  assert.deepEqual(await ignoredDigest(dir, { reviewCachePaths }), cached);
  rmSync(link);
  assert.match(await ignoredHints(dir, 0), /target\/artifact/);
  writeFileSync(join(dir, "target2/artifact.log"), "new");
  const sibling = await ignoredDigest(dir, { reviewCachePaths });
  assert.ok(sibling);
  assert.notEqual(sibling.digest, cached.digest);
  for (const protection of [{ records: ["tar?et/**"] }, { outputs: ["target/future"] }]) {
    assert.deepEqual((await ignoredDigest(dir, { reviewCachePaths, ...protection }))?.exclusions, [" cache.log"]);
  }
  gitIn(dir, "add", "-f", "target/artifact");
  assert.deepEqual((await ignoredDigest(dir, { reviewCachePaths }))?.exclusions, [" cache.log"]);
  symlinkSync("target", join(dir, "alias"));
  assert.deepEqual((await ignoredDigest(dir, { reviewCachePaths: ["alias/artifact"] }))?.exclusions, []);
  symlinkSync("target", join(dir, "alias.log"));
  assert.deepEqual((await ignoredDigest(dir, { reviewCachePaths: ["alias.log"] }))?.exclusions, []);
});

test("presentation limits do not cap the ignored digest", async () => {
  const dir = repo();
  mkdirSync(join(dir, "target"));
  for (let i = 0; i < 1025; i++) writeFileSync(join(dir, "target", String(i)), Buffer.alloc(1024));
  assert.match(await ignoredHints(dir, 0), /incomplete ignored-file enumeration/);
  const first = await ignoredDigest(dir);
  assert.ok(first);
  assert.deepEqual(await ignoredDigest(dir), first);
  writeFileSync(join(dir, "target/0"), "changed");
  const changed = await ignoredDigest(dir);
  assert.ok(changed);
  assert.notEqual(changed.digest, first.digest);
});

test("uncovered outputs and Git omissions cannot establish ignored equality", async () => {
  const dir = repo();
  write(dir, ".ralph/notes.log");
  write(dir, ".codegraph/index.log");
  const before = await ignoredDigest(dir);
  assert.ok(before);
  write(dir, ".ralph/new.log");
  write(dir, ".codegraph/new.log");
  assert.deepEqual(await ignoredDigest(dir), before);
  assert.equal(await ignoredDigest(dir, { outputs: ["./.codegraph/new.log"] }), null);
  symlinkSync(".codegraph", join(dir, "latest.log"));
  assert.equal(await ignoredDigest(dir, { records: ["latest.log/*.log"] }), null);
  assert.equal(await ignoredDigest(dir, { outputs: ["./latest.log/new.log"] }), null);
  assert.ok(await ignoredDigest(dir, { records: ["latest.log"], outputs: ["latest.log2/new.log"] }));
  const shared = mkdtempSync(join(scratch, "shared-reports-"));
  write(shared, "report.csv");
  symlinkSync(join(shared, "report.csv"), join(dir, "report.log"));
  assert.equal(await ignoredDigest(dir, { outputs: ["./report.log"] }), null);
  symlinkSync(shared, join(dir, "reports"));
  gitIn(dir, "add", "reports");
  gitIn(dir, "commit", "-qm", "Track the reports link");
  assert.ok(await ignoredDigest(dir));
  assert.equal(await ignoredDigest(dir, { records: ["reports/report.csv"] }), null);
  assert.equal(await ignoredDigest(dir, { outputs: ["reports/report.csv"] }), null);
  // Git lists an embedded repository as one path, hiding its individual files.
  gitIn(dir, "init", "--quiet", "nested");
  write(dir, "nested/output.log");
  assert.equal(await ignoredDigest(dir), null);
});
