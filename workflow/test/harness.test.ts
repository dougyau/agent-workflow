import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as B from "../lib/backlog.ts";
import { harness, loadWorkflow, T3 } from "./harness.ts";
import { effect, Effect, Option, Schema } from "./shims.ts";

function checkout(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workflow-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  // Pin identities, commit dates and gate durations. Never inherit an outer Git index or hooks.
  const env = process.env;
  process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
  t.after(() => { process.env = env; });
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Tester", GIT_AUTHOR_EMAIL: "test@example.org",
    GIT_COMMITTER_NAME: "Tester", GIT_COMMITTER_EMAIL: "test@example.org",
    GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
  });
  t.mock.method(Date, "now", () => 1577836800000);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--object-format=sha1");
  writeFileSync(join(repo, "message"), "old\n");
  git("add", "message");
  git("commit", "-qm", "Initial message");
  return { root, repo, git };
}

const scores = { completeness: 10, correctness: 10, scope: 10 };
function council(prefix: string) {
  return {
    [`${prefix}-member-1`]: {
      scores, summary: "One suggestion",
      findings: [{ dimension: "scope", severity: "nit", claim: "Use uppercase", evidence: "Lowercase greeting" }],
    },
    [`${prefix}-member-2`]: { scores, summary: "Greeting verified", findings: [] },
    [`${prefix}-synthesis`]: {
      dispositions: [{
        id: "m1-1", decision: "discard", classification: "out-of-scope",
        requirement: null, reason: "The requested greeting is lowercase",
      }],
      conflict: null, summary: "No fixes needed",
    },
  };
}

function golden(name: string, root: string, trace: unknown[]) {
  const file = new URL(`./${name}.json`, import.meta.url);
  const actual = JSON.stringify(trace, null, 2).replaceAll(root, "<root>") + "\n";
  assert.equal(actual, readFileSync(file, "utf8"));
}

const task = {
  id: "hello", title: "Greeting", goal: "Update message", expectedResult: "message contains hello",
  specRefs: ["Greeting"], dependsOn: [], gates: [{ id: "text", command: "grep -x hello message" }], metric: null,
};

for (const until of [undefined, { before: "setup" }, { after: "review-1-1-member-1" }]) {
  test(`Ralph v2 matches the same cycle trace ${until ? JSON.stringify(until) : "without pauses"}`, async (t) => {
    const { root, repo, git } = checkout(t);
    writeFileSync(join(repo, "hello.md"), "# Greeting\nWrite hello to message.\n");
    const member = t.mock.fn(() => council("review-1-1")["review-1-1-member-1"]);
    const run = harness(await loadWorkflow("../ralph.ts", 2), { repo, spec: "hello.md", maxCycles: 1 }, {
      "dispatcher-1": ({ workspace }) => {
        const file = join(workspace!.worktreePath, ".ralph/hello.dispatch.json");
        writeFileSync(file, JSON.stringify({
          changes: [{ kind: "add", task, reason: "Requested greeting" }],
          select: task.id, reason: "Only task", acceptance: null, guide: null,
        }));
        utimesSync(file, 1577836800, 1577836800);
        return { summary: "Selected greeting" };
      },
      "worker-1-1": ({ workspace }) => {
        writeFileSync(join(workspace!.worktreePath, "message"), "hello\n");
        return { status: "complete", work: "Updated message", remaining: [], commitMessage: "Greet readers" };
      },
      ...council("review-1-1"),
      "review-1-1-member-1": member,
    });
    if (until) {
      assert.deepEqual(await run.run(until), { paused: until });
      assert.equal(run.trace.at(-1).name, until.after ?? "ralph");
      assert.equal(member.mock.callCount(), until.after ? 1 : 0);
    }
    await run.run();
    assert.equal(member.mock.callCount(), 1);
    assert.equal(git("show", "ralph/hello:message"), "hello");
    golden("ralph-v2", root, run.trace);
  });
}

test("implicit Ralph starts accept optional cache paths only in v3", async () => {
  const v2 = await loadWorkflow("../ralph.ts", 2);
  const current = await loadWorkflow("../ralph.ts");
  assert.equal(current.version, 3);
  const input = { repo: "/repo", spec: "hello.md" };
  assert.ok("properties" in v2.payload && typeof v2.payload.properties === "object");
  assert.deepEqual(current.payload, {
    ...v2.payload,
    properties: { ...v2.payload.properties, reviewCachePaths: Schema.Array(Schema.String) },
  });
  assert.throws(() => harness(current, { ...input, reviewCachePaths: [1] }, {}), /schema/);
  const run = harness(current, { ...input, reviewCachePaths: ["build/cache", "test cache"] }, {});
  assert.deepEqual(await run.run({ before: "setup" }), { paused: { before: "setup" } });
});

test("v2 and implicit v3 setup preserve v1 history, progress and stall eligibility", async (t) => {
  const { root, repo, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const digest = B.digest("Greeting");
  const selection = { select: task.id, acceptance: null, guide: null, reason: "Greeting", changes: [] };
  const added = B.applySelection(B.empty("hello", digest), {
    ...selection, changes: [{ kind: "add", task, reason: "Greeting" }],
  }, digest, 1);
  assert.ok(added.ok);
  const stalled = B.endCycle(added.backlog, task.id, 1, "stall", "No progress");
  await B.save(worktree, stalled);
  for (const version of [2, undefined]) {
    const run = harness(await loadWorkflow("../ralph.ts", version), { repo, worktree, spec: "hello.md" }, {});
    await run.run({ after: "setup" });
    const loaded = run.trace.at(-1).result.backlog;
    assert.deepEqual(loaded, { ...stalled, base: git("rev-parse", "HEAD") });
    const result = B.applySelection(loaded, selection, digest, 2);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /without changing its definition/);
  }
});

test("standalone review matches the original council trace", async (t) => {
  const { root, repo } = checkout(t);
  writeFileSync(join(repo, "message"), "hello\n");
  const run = harness(await loadWorkflow("../review.ts"), {
    project: repo, target: { kind: "diff", reference: "Greeting" }, brief: "Write hello to message.",
  }, council("review"));
  assert.equal((await run.run()).verdict, "admit");
  golden("review", root, run.trace);
});

test("implicit starts choose the highest version and a pre-setup pause keeps its exact version", async () => {
  const versions = [3, 2].map((version) => T3.workflow("example", { version, payload: Schema.Struct({}) },
    Effect.fn(function* () {
      return yield* T3.step("setup", { returns: Schema.Number }, effect(() => version));
    })));
  assert.equal(await harness(await loadWorkflow(versions), {}, {}).run(), 3);
  assert.equal((await loadWorkflow(versions.toReversed())).version, 3);
  const older = harness(await loadWorkflow(versions, 2), {}, {});
  assert.deepEqual(await older.run({ before: "setup" }), { paused: { before: "setup" } });
  assert.equal(await older.run(), 2);
  await assert.rejects(loadWorkflow(versions, 1), /Unknown workflow version/);
  assert.equal((await loadWorkflow("../architecture.ts")).name, "architecture");
});

test("replay uses a fresh copy of each step result and preserves calls and questions in order", async () => {
  let calls = 0;
  const prepare = effect(() => ({ calls: ++calls }));
  const definition = T3.workflow("example", { version: 1, payload: Schema.Json },
    Effect.fn(function* () {
      const saved = yield* T3.step("prepare", { returns: Schema.Json }, prepare);
      saved.calls++;
      yield* T3.agent("writer", { brief: "Draft", returns: Schema.String });
      const answer = yield* T3.ask("confirm", { title: "Proceed?", kind: "review-incomplete" });
      if (Option.isNone(answer)) return yield* T3.stop("No reply");
      return saved.calls;
    }));
  const run = harness(definition, {}, { writer: "draft", confirm: { choice: "yes" } });
  for (const boundary of [{ after: "prepare" }, { before: "writer" }, { after: "confirm" }]) {
    assert.deepEqual(await run.run(boundary), { paused: boundary });
  }
  assert.equal(await run.run(), 2);
  assert.deepEqual(run.journal.get("prepare"), { calls: 1 });
  assert.deepEqual(run.trace.map((event) => event.kind), ["workflow", "step", "agent", "ask", "return"]);
  assert.equal(run.trace.find((event) => event.kind === "ask").askKind, "review-incomplete");
  const timeout = harness(definition, {}, { writer: "draft", confirm: null });
  assert.deepEqual(await timeout.run(), { stopped: "No reply" });
});

test("invalid step results never enter the journal", async () => {
  const definition = T3.workflow("example", { version: 1, payload: Schema.Json },
    Effect.fn(function* () {
      yield* T3.step("invalid", { returns: Schema.Json }, effect(() => ({ nested: [undefined] })));
    }));
  const run = harness(definition, {}, {});
  await assert.rejects(run.run(), /strict JSON/);
  assert.equal(run.journal.size, 0);
  const decode = Schema.decodeUnknownSync(Schema.Struct({ values: Schema.Array(Schema.NullOr(Schema.Number)) }));
  assert.throws(() => decode({ values: [null, "1"] }), /schema/);
});
