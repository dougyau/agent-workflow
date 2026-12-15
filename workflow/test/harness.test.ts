import { installFakeCli, setupTestEnv } from "./fake-cli.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { measure } from "../lib/measure.ts";
import { ralphModels } from "../lib/models.ts";
import * as B from "../lib/backlog.ts";
import { treeDelta } from "../lib/capture.ts";
import { harness, loadWorkflow, T3 } from "./harness.ts";
import { effect, Effect, Option, Schema } from "./shims.ts";

function checkout(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workflow-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  // Pin identities, commit dates and gate durations. Never inherit an outer Git index or hooks.
  setupTestEnv(t, root);
  Object.assign(process.env, {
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
    ...(prefix.startsWith("final-") ? { [`${prefix}-member-3`]: { scores, summary: "Verified", findings: [] } } : {}),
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

const deadline = { outcome: "failed", reason: "the agent's turn was stopped: it was not done after 1h" };

test("v3 rechecks gates and repeats a timed-out review in full without another worker or effort change", async (t) => {
  const run = await taskReview(t, undefined, true, undefined, " && echo check >> runs.csv");
  Object.assign(run.script, { "review-1-1-member-2": deadline }, council("review-1-2"));
  await run.run({ after: "regate-1-1-auto" });
  assert.equal(run.trace.at(-1).result.gates[0].status, "pass");
  assert.equal(readFileSync(join(run.worktree, "runs.csv"), "utf8"), "check\ncheck\n");
  await run.run();
  assert.equal(run.trace.find(e => e.name === "review-1-2-prepare").result.mode, "full");
  assert.match(run.trace.find(e => e.name === "review-1-2-member-2").brief, /technical retry of the same attempt/);
  assert.deepEqual(run.trace.filter(e => /^(worker|effort|regate)-/.test(e.name) || e.kind === "ask")
    .map(e => e.name), ["worker-1-1", "regate-1-1-auto"]);
  assert.equal(run.git("show", "greeting: new.txt"), "abc");
});

test("v3 asks on the second timeout even across a resume", async (t) => {
  const run = await taskReview(t);
  Object.assign(run.script, council("review-1-2"), {
    "review-1-1-synthesis": deadline,
    "review-1-2-member-2": deadline,
    "review-decide-1-2": { choice: "stop" },
  });
  await run.run({ after: "review-1-2-check" });
  await run.run();
  assert.deepEqual(run.trace.filter(e => e.kind === "ask").map(e => e.name), ["review-decide-1-2"]);
  assert.equal(run.trace.filter(e => e.name?.startsWith("regate-")).length, 1);
});

for (const after of ["review-1-1-check", "regate-1-1-auto", "review-1-2-synthesis", "review-1-2-check"]) {
  test(`v3 refuses changed ignored output when resuming a timeout after ${after}`, async (t) => {
    const run = await taskReview(t);
    Object.assign(run.script, council("review-1-2"));
    run.script["review-1-1-member-2"] = deadline;
    run.script["review-decide-1-2"] = { choice: "stop" };
    await run.run({ after });
    writeFileSync(join(run.worktree, " report.csv"), "different output");
    await run.run();
    const regate = run.trace.find(e => e.name === "regate-1-1-auto");
    assert.equal(regate.result === null, after === "review-1-1-check");
    assert.equal(run.trace.find(e => e.kind === "ask").askKind, "review-incomplete");
  });
}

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

test("Ralph v3 accepts optional cache paths", async () => {
  const v2 = await loadWorkflow("../ralph.ts", 2);
  const current = await loadWorkflow("../ralph.ts", 3);
  assert.equal(current.version, 3);
  const input = { repo: "/repo", spec: "hello.md" };
  assert.ok("properties" in v2.payload && typeof v2.payload.properties === "object");
  assert.deepEqual(current.payload, {
    ...v2.payload,
    properties: { ...v2.payload.properties, providerPrompts: Schema.Boolean, reviewCachePaths: Schema.Array(Schema.String) },
  });
  assert.throws(() => harness(current, { ...input, reviewCachePaths: [1] }, {}), /schema/);
  const run = harness(current, { ...input, reviewCachePaths: ["build/cache", "test cache"] }, {});
  assert.deepEqual(await run.run({ before: "setup" }), { paused: { before: "setup" } });
});

test("v2, v3 and implicit v4 setup preserve v1 history, progress and stall eligibility", async (t) => {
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
  for (const version of [2, 3, undefined]) {
    const run = harness(await loadWorkflow("../ralph.ts", version), { repo, worktree, spec: "hello.md" }, {});
    await run.run({ after: "setup" });
    const loaded = run.trace.at(-1).result.backlog;
    assert.deepEqual(loaded, { ...stalled, base: git("rev-parse", "HEAD") });
    const result = B.applySelection(loaded, selection, digest, 2);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /without changing its definition/);
  }
});

test("standalone review with explicit members matches the original council trace", async (t) => {
  const { root, repo } = checkout(t);
  writeFileSync(join(repo, "message"), "hello\n");
  const run = harness(await loadWorkflow("../review.ts"), {
    members: ralphModels({}, {}).review.members,
    project: repo, target: { kind: "diff", reference: "Greeting" }, brief: "Write hello to message.",
  }, council("review"));
  assert.equal((await run.run()).verdict, "admit");
  golden("review", root, run.trace);
});

test("standalone review tailors each member and the synthesizer without changing the material", async (t) => {
  const { repo } = checkout(t);
  const run = harness(await loadWorkflow("../review.ts"), {
    project: repo, providerPrompts: true, target: { kind: "plan", reference: "Greeting", material: "Send a greeting" },
    brief: "Verify the greeting.", synthesizer: { instanceId: "antigravity", model: "neon" },
  }, { ...council("review"), "review-member-3": { scores, summary: "OK", findings: [] } });
  assert.equal((await run.run()).verdict, "admit");
  const [claude, codex, neon, synthesis] = run.trace.filter(e => e.kind === "agent").map(e => e.brief);
  for (const message of [claude, codex, neon, synthesis]) assert.match(message, /Send a greeting/);
  assert.match(claude, /`ponytail:ponytail-review`/);
  assert.match(codex, /\$ponytail:ponytail-review/);
  assert.doesNotMatch(neon, /ponytail:ponytail-review/);
  assert.match(synthesis, /disputed claims/);
});

test("oversized standalone requests stop before launching any reviewer", async (t) => {
  const { repo } = checkout(t);
  const run = harness(await loadWorkflow("../review.ts"), {
    project: repo, target: { kind: "plan", reference: "Greeting" }, brief: "x".repeat(120_000),
  }, {});
  assert.match((await run.run()).stopped, /120000.*checkout paths/);
  assert.ok(!run.trace.some(e => e.kind === "agent"));
});

test("oversized standalone synthesis preserves the checkout check and explains the incomplete round", async (t) => {
  const { repo } = checkout(t);
  const answers = council("review");
  answers["review-member-1"].summary = "x".repeat(120_000);
  const run = harness(await loadWorkflow("../review.ts"), {
    project: repo, target: { kind: "plan", reference: "Greeting" }, brief: "Verify the greeting.",
  }, { ...answers, "review-member-3": { scores, summary: "OK", findings: [] } });
  const result = await run.run();
  assert.equal(result.verdict, "incomplete");
  assert.match(result.reason, /synthesis exceeds 120000/);
  assert.ok(run.trace.some(e => e.name === "review-check"));
  assert.ok(!run.trace.some(e => e.name === "review-synthesis"));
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

test("v3 carries sourced criteria and current author evidence through repair and technical retry", async (t) => {
  const { root, repo, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  const spec = "# Greeting\nWrite exactly one line, hello.\n# Exclusions\nLeave flags alone.";
  writeFileSync(join(repo, "hello.md"), spec);
  const digest = B.digest(spec);
  const selection = { select: task.id, reason: "Greeting", acceptance: null, guide: null, changes: [] };
  const added = B.applySelection(B.empty("hello", digest), {
    ...selection, changes: [{ kind: "add", task, reason: "Greeting" }],
  }, digest, 1);
  assert.ok(added.ok);
  const old = B.recordAttempt(added.backlog, task.id, {
    status: "continue", work: "Draft", remaining: ["Check output"], findings: ["Maybe require a 5 MB limit"],
  }, { ran: false, gates: [], mutated: false, metric: null }).backlog;
  await B.save(worktree, old);

  const initial = "grep found hello, line count pending";
  const updated = "wc -l message returned 1";
  const complete = (work: string) => ({ status: "complete", work, remaining: [], commitMessage: "Greet readers" });
  const run = harness(await loadWorkflow("../ralph.ts", 3), {
    repo, worktree, spec: "hello.md", maxCycles: 1,
    notes: ["Greeting uses lowercase", "Billing uses USD", "Example only: add emoji…"],
  }, {
    "dispatcher-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.dispatch.json"), JSON.stringify(selection));
      return { summary: "Keep the old task" };
    },
    "worker-1-1": () => {
      writeFileSync(join(worktree, "message"), "hello\nextra\n");
      return complete(initial);
    },
    ...council("review-1-1"),
    "review-1-1-member-1": {
      scores, summary: "Extra line found",
      findings: [{ dimension: "correctness", severity: "major", claim: "Two lines", evidence: "Line 2 is extra" }],
    },
    "review-1-1-synthesis": {
      dispositions: [{ id: "m1-1", decision: "include", classification: "scoped-defect",
        requirement: "Greeting", reason: "Only one line allowed" }],
      conflict: null, summary: "Fix line count",
    },
    "worker-1-2": { status: "continue", work: "Counting lines", remaining: ["Remove extra line"] },
    "worker-1-3": () => {
      writeFileSync(join(worktree, "message"), "failed gate\n");
      return complete("Intermediate edit");
    },
    "worker-1-4": () => {
      writeFileSync(join(worktree, "message"), "hello\n");
      return complete(updated);
    },
    ...council("review-1-2"),
    "review-1-2-synthesis": { outcome: "failed", reason: "Offline" },
    "review-decide-1-2": { choice: "retry" },
    ...council("review-1-3"),
  });
  await run.run();
  const event = (name: string) => run.trace.find((entry) => entry.name === name);
  assert.deepEqual(event("apply-1").result.backlog.tasks, old.tasks);
  const dispatch = event("dispatcher-1").brief;
  assert.match(dispatch, /goal and cite its sources in specRefs.*expectedResult.*user\s+or caller/);
  assert.match(dispatch, /Where relevant, include a limit, a guarantee/);
  assert.match(dispatch, /Reuse existing gates and tests.*No mandatory sections or test per example/);
  assert.match(dispatch, /rewrite pending tasks for style/);
  assert.match(dispatch, /invalid date identifies its row.*Public flags stay unchanged.*importer tests and CLI help/);
  const criteria = (brief: string) => {
    for (const source of [task.goal, task.expectedResult, '"specRefs"', spec, "Greeting uses lowercase",
      "Billing uses USD", "Example only: add emoji…"]) assert.ok(brief.includes(source), source);
    assert.match(brief, /only human clarifications relevant/);
    assert.match(brief, /older task may omit an applicable spec requirement. It still holds/);
    assert.match(brief, /finding hint,\s+a truncated note or an unsupported example creates no requirement/);
  };
  const worker = event("worker-1-1");
  criteria(worker.brief);
  assert.match(worker.brief, /each observable outcome.*most likely counterexample/);
  assert.match(worker.brief, /interacting boundary conditions.*affected callers/);
  const repair = event("worker-1-2").brief;
  assert.match(repair, /Two lines[\s\S]*underlying cause[\s\S]*equivalent cases within this task's scope/);
  assert.match(repair, /interactions with previous repairs/);
  for (const name of ["worker-1-3", "worker-1-4"]) {
    assert.doesNotMatch(event(name).brief, /For each admitted finding/);
  }
  assert.equal(worker.model.options[0].value, "low");
  assert.equal(readFileSync(join(root, "t3.calls"), "utf8"), "reasoningEffort=medium\n");
  assert.match(worker.brief, /Maybe require a 5 MB limit/);
  for (const call of [worker, event("worker-1-2"), event("worker-1-3"), event("worker-1-4")]) {
    assert.deepEqual(call.result.thread, worker.result.thread);
    assert.match(call.brief, /Update work for each criterion.*checkable reference.*observed result.*pending/);
  }
  for (const round of [1, 2, 3]) {
    const prepared = event(`review-1-${round}-prepare`).result;
    assert.equal(prepared.reference.attempt, round === 1 ? 1 : 4);
    assert.equal(prepared.reference.round, `review-1-${round}`);
    assert.equal(prepared.mode, round === 2 ? "incremental" : "full");
    const first = event("review-1-1-prepare").result;
    assert.deepEqual(prepared.previous, round === 2 ? { round: "review-1-1", attempt: 1, before: first.before } : null);
    if (round === 2) {
      assert.equal(event("gates-1-3").result.gates[0].status, "fail");
      assert.equal(prepared.reference.scope, first.reference.scope);
      assert.match(prepared.material, /Solo diferencias desde la ronda 1 hasta 2\. El cambio total está en el checkout/);
      assert.match(prepared.material, /-extra\nEnd patch/);
      assert.doesNotMatch(prepared.material, /failed gate|-old/);
    }
    for (const role of ["member-1", "member-2", "synthesis"]) {
      const brief = event(`review-1-${round}-${role}`).brief;
      criteria(brief);
      assert.ok(brief.includes(prepared.material));
      assert.match(brief, /independently verify the author's claim.*In synthesis, contrast\s+both members' findings/);
      assert.doesNotMatch(brief, /Counting lines/);
      assert.equal(brief.split(initial).length - 1, round === 1 ? 1 : 0);
      assert.equal(brief.split(updated).length - 1, round === 1 ? 0 : 1);
      assert.ok(brief.includes(`Author's claim for worker attempt ${round === 1 ? 1 : 4}`));
      assert.equal(brief.includes("technical retry of the same attempt"), round === 3);
      assert.equal(brief.includes("## Earlier rounds"), round > 1);
      assert.equal(brief.indexOf("Author's claim") > brief.indexOf("## Brief"), round === 1);
      assert.match(brief, /## T3 gate results\s+The workflow .*passed:\s+- text: grep -x hello message/);
      if (role === "synthesis") {
        assert.match(brief, /Greeting verified/);
        assert.match(brief, round === 1 ? /Extra line found/ : /One suggestion/);
      } else {
        assert.match(brief, /reachable trigger and observable consequence[\s\S]*leaves required work undone/);
        assert.match(brief, /Group symptoms with one cause[\s\S]*speculative hardening/);
        assert.doesNotMatch(brief, /Greeting verified|Extra line found|One suggestion/);
      }
    }
  }
});

for (const failure of ["member", "synthesis", "mutation", "member then confirmed"]) {
  test(`v3 retries the full task with provisional hints after ${failure}`, async (t) => {
    const { repo } = checkout(t);
    writeFileSync(join(repo, "hello.md"), "# Greeting\nWrite exactly one line, hello.\n");
    const confirmed = failure === "member then confirmed";
    let worktree: string;
    const worker = (message: string) => () => {
      writeFileSync(join(worktree, "message"), message);
      if (confirmed) writeFileSync(join(worktree, "banner"), "Unrequested banner");
      return { status: "complete", work: "Updated greeting", remaining: [], commitMessage: "Greet readers" };
    };
    const failed = { outcome: "failed", reason: "Offline" };
    const minor = { dimension: "correctness", severity: "minor", claim: "Missing fallback", evidence: "Empty locale" };
    const followUp = "Handle empty locale on the base";
    const discard = { id: "m1-1", decision: "discard", classification: "out-of-scope",
      requirement: null, reason: "Already on base", followUp };
    const synthesis = { dispositions: [discard], conflict: null, summary: "Outside this task" };
    const run = harness(await loadWorkflow("../ralph.ts", 3), { repo, spec: "hello.md", maxCycles: 1 }, {
      "dispatcher-1": ({ workspace }) => {
        worktree = workspace!.worktreePath;
        writeFileSync(join(worktree, ".ralph/hello.dispatch.json"), JSON.stringify({
          changes: [{ kind: "add", task, reason: "Greeting" }],
          select: task.id, reason: "Greeting", acceptance: null, guide: null,
        }));
        return { summary: "Greeting" };
      },
      "worker-1-1": worker("hello\nextra\n"),
      ...council("review-1-1"),
      "review-1-1-member-2": { scores, summary: "Extra line",
        findings: [{ ...minor, severity: "major", claim: "Two lines", evidence: "Line 2" }] },
      "review-1-1-synthesis": {
        dispositions: [
          ...council("review-1-1")["review-1-1-synthesis"].dispositions,
          { id: "m2-1", decision: "include", classification: "scoped-defect", requirement: "Greeting", reason: "One line" },
        ], conflict: null, summary: "Fix line count",
      },
      "worker-1-2": worker("hello\n"),
      "review-1-2-member-1": ({ workspace }) => {
        if (failure === "mutation") writeFileSync(join(workspace!.worktreePath, "message"), "hello\n\n");
        return { scores, summary: "Locale issue", findings: [minor] };
      },
      "review-1-2-member-2": failure.startsWith("member") ? failed : { scores, summary: "OK", findings: [] },
      "review-1-2-synthesis": failure === "synthesis" ? failed : synthesis,
      "review-decide-1-2": { choice: "retry" },
      "review-1-3-member-1": { scores, summary: "Rechecked locale", findings: [minor] },
      "review-1-3-member-2": { scores, summary: "Checked scope", findings: confirmed ? [
        { dimension: "scope", severity: "major", file: "banner", claim: "Extra banner", evidence: "Only message requested" },
      ] : [] },
      "review-1-3-synthesis": confirmed ? {
        ...synthesis, dispositions: [discard, { id: "m2-1", decision: "include", classification: "scoped-defect",
          requirement: "Greeting", reason: "Banner outside scope" }],
      } : { ...synthesis, dispositions: [{ ...discard, followUp: null, reason: "Not reproduced" }] },
      "worker-1-3": () => {
        rmSync(join(worktree, "banner"));
        return { status: "complete", work: "Removed banner", remaining: [], commitMessage: "Greet readers" };
      },
      ...council("review-1-4"),
    });
    await run.run();
    const event = (name: string) => run.trace.find((entry) => entry.name === name);
    assert.equal(event("review-1-3-prepare").result.mode, "full");
    assert.equal(event("review-1-3-prepare").result.previous, null);
    assert.equal(event("review-1-2-check").result.mutated, failure === "mutation");
    assert.equal(event("review-decide-1-2").askKind, "review-incomplete");
    if (failure === "mutation") {
      assert.equal(event("review-decide-1-2").data.reason, "a reviewer changed the checkout during the review");
    }
    assert.equal(event("regate-1-2").result.gates[0].status, "pass");
    for (const role of ["member-1", "member-2", "synthesis"]) {
      const brief = event(`review-1-3-${role}`).brief;
      assert.doesNotMatch(brief, /Already recorded for later|Earlier rounds already reviewed/);
      const history = brief.split("## Earlier rounds")[1].split("## ")[0];
      assert.match(history, /Admitted, to be fixed:\n- .*Two lines/);
      assert.match(history, /Discarded:\n- .*Use uppercase/);
      assert.match(history, /Keep valid discards unless new evidence/);
      const hints = history.split("Round 2: incomplete.")[1];
      assert.match(hints, /Provisional hints.*raise these again.*minor findings/);
      assert.match(hints, /minor: Missing fallback \(Empty locale\)/);
      assert.doesNotMatch(hints, /Admitted, to be fixed|Discarded:/);
      assert.equal(hints.includes(followUp), failure !== "synthesis");
      assert.match(history, /Review the full change. Assume no coverage for this attempt/);
      assert.match(history, /"nit" only if .*unchanged since a valid round covered it in the same scope/);
      assert.match(history, /Major and blocker findings remain admissible anywhere in the change/);
    }
    if (confirmed) {
      assert.equal(event("review-1-4-prepare").result.mode, "incremental");
      assert.equal(event("review-1-4-prepare").result.previous.round, "review-1-3");
      assert.match(event("worker-1-3").brief, /Extra banner/);
      assert.match(event("review-1-4-member-1").brief, /Already recorded for later[\s\S]*Handle empty locale/);
    }
    assert.deepEqual(event(confirmed ? "commit-1-3" : "commit-1-2").result.followUps ?? [], confirmed ? [followUp] : []);
  });
}

async function taskReview(t: TestContext, duringReview?: (worktree: string) => void, review = true,
  options: { reviewCachePaths?: string[]; providerPrompts?: boolean } = { reviewCachePaths: ["./cache/", "cache"] }, gateSuffix = "") {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, ".git/info/exclude"), "*.csv\ncache/\n");
  writeFileSync(join(repo, "hello.md"), "Write abc to the new file and generate a report.");
  const answers = council("review-1-1");
  const script: Parameters<typeof harness>[2] = {
    "dispatcher-1": () => {
      const file = join(worktree, ".ralph/hello.dispatch.json");
      writeFileSync(file, JSON.stringify({
        changes: [{ kind: "add", task: { ...task, gates: [{ id: "text", command: "grep -x abc ' new.txt'" + gateSuffix }], goal: "Generate report", expectedResult: "abc" }, reason: "Report" }],
        select: task.id, reason: "Report", acceptance: null, guide: null,
      }));
      utimesSync(file, 1577836800, 1577836800);
      return { summary: "Generate report" };
    },
    "worker-1-1": () => {
      writeFileSync(join(worktree, " new.txt"), "abc", { mode: 0o644 });
      writeFileSync(join(worktree, " report.csv"), "output");
      mkdirSync(join(worktree, "cache"));
      writeFileSync(join(worktree, "cache/log"), "build");
      return { status: "complete", work: "Generated report", remaining: [], commitMessage: "Generate report" };
    },
    ...answers,
    "review-1-1-member-1": () => {
      duringReview?.(worktree);
      return answers["review-1-1-member-1"];
    },
    "review-decide-1-1": { choice: "stop" },
  };
  const run = harness(await loadWorkflow("../ralph.ts", 3), {
    repo, worktree, spec: "hello.md", maxCycles: 1, review, ...options,
  }, script);
  return { ...run, script, root, git, worktree, prepared: () => run.trace.find(e => e.name === "review-1-1-prepare").result };
}

test("v3 journals full material once and replays the same task across every review boundary", async (t) => {
  let baseline: string;
  for (const replay of [false, true]) {
    await t.test(replay ? "resumed" : "uninterrupted", async (t) => {
      const run = await taskReview(t, undefined, true, { reviewCachePaths: ["./cache/", "cache"], providerPrompts: true });
      if (replay) {
        for (const boundary of [{ after: "gates-1-1" }, { before: "review-1-1-prepare" },
          { after: "review-1-1-prepare" }, { after: "review-1-1-member-1" }, { after: "review-1-1-check" }]) {
          assert.deepEqual(await run.run(boundary), { paused: boundary });
        }
      }
      await run.run();
      const { mode, reason, material, reference, untrackedHash } = run.prepared();
      assert.equal(mode, "full");
      assert.ok(reason);
      assert.equal(reference.version, 1);
      assert.equal(reference.round, "review-1-1");
      assert.equal(reference.attempt, 1);
      assert.equal(run.git("show", reference.tree + ": new.txt"), "abc");
      assert.match(reference.ignoredDigest, /^[0-9a-f]{64}$/);
      assert.match(reference.untrackedHash, /^[0-9a-f]{64}$/);
      assert.equal(reference.untrackedHash, untrackedHash);
      assert.deepEqual(reference.exclusions, ["cache"]);
      for (const part of [`git diff ${run.git("rev-parse", "HEAD")} --`, "git ls-files --others --exclude-standard",
        "git ls-files --others --ignored --exclude-standard", "-z", '" new.txt"', '" report.csv"', '"cache/log"', '["cache"]',
        "partial", "grouped", "missing", "empty diff", "spec outputs and records"]) assert.ok(material.includes(part), part);
      const calls = run.trace.filter(e => e.kind === "agent" && e.name.startsWith("review-"));
      assert.equal(calls.length, 3);
      for (const call of calls) assert.ok(call.brief.includes(material));
      assert.notEqual(calls[0].brief, calls[1].brief);
      assert.match(run.trace.find(e => e.name === "worker-1-1").brief, /reuse existing coverage/);
      assert.equal(run.git("show", "greeting: new.txt"), "abc");
      const trace = JSON.stringify(run.trace).replaceAll(run.root, "<root>");
      if (replay) assert.equal(trace, baseline);
      else baseline = trace;
    });
  }
});

for (const path of ["message", "added.txt", " new.txt"]) {
  test(`v3 regates and reviews the full checkout after a post-check edit to ${path}`, async (t) => {
    const run = await taskReview(t);
    Object.assign(run.script, { "review-decide-1-1": { choice: "retry" } }, council("review-1-2"));
    await run.run({ after: "review-1-1-check" });
    if (path === " new.txt") chmodSync(join(run.worktree, path), 0o755);
    else writeFileSync(join(run.worktree, path), "edited");
    await run.run({ after: "review-decide-1-1" });
    assert.equal(run.trace.at(-1).askKind, "review-incomplete");
    assert.equal(run.git("rev-parse", "greeting"), run.git("rev-parse", "main"));
    await run.run();
    assert.equal(run.trace.find(e => e.name === "regate-1-1").result.gates[0].status, "pass");
    const retry = run.trace.find(e => e.name === "review-1-2-prepare").result;
    assert.equal(retry.mode, "full");
    assert.equal(retry.previous, null);
    for (const member of [1, 2]) {
      assert.ok(run.trace.find(e => e.name === `review-1-2-member-${member}`).brief.includes(retry.material));
    }
    assert.equal(run.git("rev-parse", "greeting^{tree}"), retry.reference.tree);
    assert.equal(run.git("rev-list", "--count", "main..greeting"), "1");
    assert.equal(run.trace.filter(e => e.kind === "agent" && e.name.startsWith("review-")).length, 6);
  });
}

test("v3 withholds review material for an untracked mode change after gates", async (t) => {
  const run = await taskReview(t);
  await run.run({ after: "gates-1-1" });
  chmodSync(join(run.worktree, " new.txt"), 0o755);
  Object.assign(run.script, { "review-decide-1-1": { choice: "retry" } }, council("review-1-2"));
  await run.run({ after: "review-1-1-prepare" });
  await run.run({ after: "review-decide-1-1" });
  assert.equal(run.prepared().material, "");
  assert.equal(run.prepared().reference, null);
  assert.equal(run.trace.some(e => e.kind === "agent" && e.name.startsWith("review-")), false);
  assert.deepEqual(run.journal.get("review-1-1-check"), { mutated: true });
  assert.equal(run.trace.find(e => e.kind === "ask").askKind, "review-incomplete");
  assert.equal(run.trace.at(-1).data.reason, "Checkout changed after gates");
  await run.run();
  const retry = run.journal.get("review-1-2-prepare");
  assert.equal(retry.mode, "full");
  assert.equal(retry.previous, null);
});

for (const edited of [false, true]) {
  test(`v3 human admission ${edited ? "refuses edits after" : "commits the state from"} the regate`, async (t) => {
    const run = await taskReview(t, cwd => writeFileSync(join(cwd, "message"), "regated"));
    run.script["review-decide-1-1"] = { choice: "admit", reason: "Verified manually" };
    run.script["review-decide-1-1-2"] = { choice: "stop" };
    await run.run({ after: "regate-1-1" });
    if (edited) writeFileSync(join(run.worktree, "message"), "later");
    await run.run();
    assert.equal(run.git("show", "greeting:message"), edited ? "old" : "regated");
    assert.equal(run.git("rev-list", "--count", "main..greeting"), edited ? "0" : "1");
    assert.equal(run.trace.filter(e => e.askKind === "review-incomplete").length, edited ? 2 : 1);
  });
}

for (const change of ["executable", "symlink", "bytes", "tracked"]) {
  for (const resume of [false, true]) {
    test(`v3 rejects ${change} mutation ${resume ? "on resume" : "during review"}`, async (t) => {
      const mutate = (cwd: string) => {
        const path = join(cwd, " new.txt");
        if (change === "executable") chmodSync(path, 0o755);
        if (change === "symlink") {
          rmSync(path);
          writeFileSync(join(cwd, "same.csv"), "abc");
          symlinkSync("same.csv", path);
        }
        if (change === "bytes") writeFileSync(path, "xyz");
        if (change === "tracked") writeFileSync(join(cwd, "message"), "changed");
      };
      const run = await taskReview(t, resume ? undefined : mutate);
      if (resume) {
        await run.run({ after: "review-1-1-prepare" });
        mutate(run.worktree);
      }
      await run.run();
      assert.ok(run.prepared().reference);
      assert.deepEqual(run.journal.get("review-1-1-check"), { mutated: true });
      assert.deepEqual(run.trace.filter(e => e.kind === "ask").map(e => e.askKind), ["review-incomplete"]);
      assert.equal(run.journal.has("commit-1-1"), false);
      assert.equal(run.git("rev-parse", "greeting"), run.git("rev-parse", "HEAD"));
    });
  }
}

test("v3 leaves the commit pending until the reviewed branch is restored", async (t) => {
  const run = await taskReview(t);
  await run.run({ after: "review-1-1-check" });
  run.git("-C", run.worktree, "switch", "-qc", "other");
  run.git("-C", run.worktree, "commit", "-qm", "Other branch", "--allow-empty");
  await assert.rejects(run.run(), /on other/);
  assert.equal(run.journal.has("commit-1-1"), false);
  run.git("-C", run.worktree, "switch", "-q", "greeting");
  await run.run();
  assert.equal(run.git("show", "greeting: new.txt"), "abc");
  assert.equal(run.trace.some(e => e.kind === "ask"), false);
});

for (const pause of ["before save", "after save", "different tree", "human admit", "symlink"]) {
  test(`v3 verifies a commit missing from the journal: ${pause}`, async (t) => {
    const run = await taskReview(t, pause === "human admit"
      ? cwd => writeFileSync(join(cwd, "message"), "regated") : undefined);
    if (pause === "human admit") run.script["review-decide-1-1"] = { choice: "admit", reason: "Verified" };
    if (pause === "symlink") {
      await run.run({ before: "gates-1-1" });
      symlinkSync("message", join(run.worktree, "link"));
    }
    if (pause === "after save") {
      await run.run({ after: "commit-1-1" });
      run.journal.delete("commit-1-1");
    } else {
      await run.run({ before: "commit-1-1" });
      if (pause === "different tree") writeFileSync(join(run.worktree, "message"), "unexpected");
      run.git("-C", run.worktree, "add", "--all");
      run.git("-C", run.worktree, "commit", "-qm", "Generate report");
    }
    const sha = run.git("rev-parse", "greeting");
    await run.run();
    if (pause === "different tree") {
      assert.equal(run.trace.find(e => e.kind === "ask").askKind, "review-incomplete");
      assert.equal(run.git("rev-parse", "greeting"), run.git("rev-parse", "main"));
    } else {
      assert.equal(run.trace.filter(e => e.kind === "ask").length, pause === "human admit" ? 1 : 0);
      assert.equal(run.git("rev-parse", "greeting"), sha);
      const saved = await B.load(run.worktree, "hello", "");
      assert.equal(B.find(saved, task.id)?.commit, sha);
      assert.deepEqual(run.journal.get("commit-1-1"), saved);
    }
  });
}

for (const edit of ["none", "unstaged", "untracked", "staged"]) {
  test(`v3 checks interrupted staging before commit with edits: ${edit}`, async (t) => {
    const run = await taskReview(t);
    await run.run({ before: "commit-1-1" });
    if (edit === "staged") writeFileSync(join(run.worktree, "message"), "changed");
    run.git("-C", run.worktree, "add", "--all");
    if (edit === "unstaged") writeFileSync(join(run.worktree, "message"), "changed");
    if (edit === "untracked") writeFileSync(join(run.worktree, "extra"), "changed");
    await run.run();
    assert.equal(run.trace.some(e => e.askKind === "review-incomplete"), edit !== "none");
    assert.equal(run.git("rev-list", "--count", "main..greeting"), edit === "none" ? "1" : "0");
  });
}

for (const failure of ["timeout", "symlink", "conflict", "nested repository"]) {
  test(`v3 still delivers full material and exact ignored hints after capture ${failure}`, async (t) => {
    const run = await taskReview(t);
    await run.run({ before: failure === "timeout" ? "review-1-1-prepare" : "gates-1-1" });
    if (failure === "timeout") {
      t.mock.method(AbortSignal, "timeout", (ms: number) => {
        assert.equal(ms, 60_000);
        return AbortSignal.abort();
      });
    } else if (failure === "nested repository") {
      run.git("-C", run.worktree, "init", "-q", "nested");
      run.git("-C", join(run.worktree, "nested"), "commit", "--allow-empty", "-qm", "Nested");
    } else if (failure === "symlink") {
      symlinkSync("message", join(run.worktree, "link"));
    } else {
      const blob = run.git("rev-parse", "HEAD:message");
      execFileSync("git", ["update-index", "--index-info"], { cwd: run.worktree,
        input: `0 ${"0".repeat(40)}\tmessage\n100644 ${blob} 2\tmessage\n100644 ${blob} 3\tmessage\n` });
    }
    await run.run();
    const { mode, reference, reason, material } = run.prepared();
    assert.equal(mode, "full");
    assert.equal(reference, null);
    assert.match(reason, failure === "timeout" ? /timed out/ : failure === "nested repository" ? /hash unavailable/ : /capture unavailable/);
    assert.match(material, /" report.csv"/);
    assert.equal(run.trace.filter(e => e.kind === "agent" && e.brief.includes(material)).length, 3);
    assert.equal(run.trace.some(e => e.kind === "ask"), false);
    assert.ok(run.journal.has("commit-1-1"));
    assert.equal(run.trace.find(e => e.name === "gates-1-1").result.state.tree, run.git("rev-parse", "greeting^{tree}"));
  });
}

test("v3 completes full review when Git warns about an unreadable directory", async (t) => {
  if (process.getuid?.() === 0) return t.skip("Root can read directories with mode 000");
  const run = await taskReview(t);
  await run.run({ before: "gates-1-1" });
  const dir = join(run.worktree, "unreadable");
  mkdirSync(dir);
  chmodSync(dir, 0);
  try {
    await run.run();
  } finally {
    chmodSync(dir, 0o700);
  }
  const { mode, reference, mutated, material } = run.prepared();
  assert.equal(mode, "full");
  assert.equal(reference, null);
  assert.equal(mutated, false);
  assert.match(material, /Untracked files.*\nList omitted.*could not be read.*Inspect the checkout/);
  assert.deepEqual(run.trace.filter(e => e.kind === "agent" && e.name.startsWith("review-")).map(e => e.name),
    ["review-1-1-member-1", "review-1-1-member-2", "review-1-1-synthesis"]);
  assert.equal(run.trace.some(e => e.kind === "ask"), false);
  assert.equal(run.git("rev-list", "--count", "main..greeting"), "1");
});

for (const invalid of ["branch", "HEAD"]) {
  test(`v3 rejects a wrong live ${invalid} before review`, async (t) => {
    const run = await taskReview(t);
    await run.run({ before: "review-1-1-prepare" });
    if (invalid === "branch") run.git("-C", run.worktree, "switch", "-qc", "other");
    else run.git("-C", run.worktree, "commit", "-qm", "Unexpected", "--allow-empty");
    await assert.rejects(run.run(), invalid === "branch" ? /on other/ : /trusted HEAD/);
    assert.equal(run.journal.has("review-1-1-prepare"), false);
  });
}

test("v3 skips task capture with review disabled", async (t) => {
  const run = await taskReview(t, undefined, false);
  await run.run();
  assert.ok(run.journal.has("commit-1-1"));
  assert.equal(run.trace.some(e => e.name?.startsWith("review-")), false);
});

test("a visible edit during v3 preparation withholds mixed material and skips the council", async (t) => {
  const run = await taskReview(t);
  await run.run({ before: "review-1-1-prepare" });
  const deadline = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    writeFileSync(join(run.worktree, "message"), "changed");
    return deadline(ms);
  }, { times: 1 });
  await run.run({ after: "review-1-1-prepare" });
  await run.run();
  assert.equal(run.prepared().material, "");
  assert.equal(run.prepared().reference, null);
  assert.equal(run.trace.some(e => e.kind === "agent" && e.name.startsWith("review-")), false);
  assert.deepEqual(run.journal.get("review-1-1-check"), { mutated: true });
  const ask = run.trace.find(e => e.kind === "ask");
  assert.equal(ask.askKind, "review-incomplete");
  assert.equal(ask.data.reason, "Checkout changed during preparation");
});

test("v3 rejects a mismatched journal reference before delivering material", async (t) => {
  const run = await taskReview(t);
  await run.run({ after: "review-1-1-prepare" });
  const saved = run.prepared();
  run.journal.set("review-1-1-prepare", { ...saved, reference: { ...saved.reference, round: "review-2-1" } });
  await assert.rejects(run.run(), /Invalid review reference/);
  assert.equal(run.journal.has("review-1-1-member-1"), false);
});

test("v3 resumes from recorded material after losing the tree and changing only ignored output", async (t) => {
  const run = await taskReview(t);
  await run.run({ after: "review-1-1-prepare" });
  const { material, reference } = run.prepared();
  rmSync(join(run.root, "repo/.git/objects", reference.tree.slice(0, 2), reference.tree.slice(2)));
  writeFileSync(join(run.worktree, "later.csv"), "new ignored output");
  await run.run();
  for (const call of run.trace.filter(e => e.kind === "agent" && e.name.startsWith("review-"))) {
    assert.ok(call.brief.includes(material));
    assert.doesNotMatch(call.brief, /later\.csv/);
  }
  assert.deepEqual(run.journal.get("review-1-1-check"), { mutated: false });
  assert.ok(run.journal.has("commit-1-1"));
});

const repaired = { status: "complete", work: "Checked report", remaining: [], commitMessage: "Generate report" };

function revise(prefix: string, claim = "Missing report column") {
  return {
    ...council(prefix),
    [`${prefix}-member-1`]: {
      scores, summary: "Missing output",
      findings: [{ dimension: "correctness", severity: "major", file: " report.csv",
        claim, evidence: "Only one column" }],
    },
    [`${prefix}-synthesis`]: {
      dispositions: [{ id: "m1-1", decision: "include", classification: "scoped-defect",
        requirement: "Report", reason: "Missing column" }],
      conflict: null, summary: "Fix report",
    },
  };
}

for (const change of ["undeclared", "empty", "declared", "exclusions", "scope"]) {
  test(`v3 compares ignored caches and review scope at both ends: ${change}`, async (t) => {
    const run = await taskReview(t, undefined, true, change === "undeclared" ? {} :
      change === "empty" ? { reviewCachePaths: [] } : undefined);
    Object.assign(run.script, revise("review-1-1"), {
      "worker-1-2": () => {
        if (change === "exclusions") rmSync(join(run.worktree, "cache"), { recursive: true });
        else writeFileSync(join(run.worktree, "cache/log"), "rebuild");
        return repaired;
      },
    }, council("review-1-2"));
    if (change === "scope") {
      await run.run({ after: "settle-1-2" });
      const backlog = run.journal.get("settle-1-2") as B.Backlog;
      run.journal.set("settle-1-2", { ...backlog, human: ["Include a timestamp"] });
    }
    await run.run();
    const first = run.prepared();
    assert.equal(first.previous, null);
    assert.equal(first.reference.cycle, 1);
    assert.equal(first.reference.task, task.id);
    assert.equal(first.reference.checkout, run.worktree);
    assert.equal(first.reference.branch, "greeting");
    assert.equal(first.reference.head, run.git("rev-parse", "main"));
    assert.match(first.reference.scope, /^[a-f0-9]{64}$/);
    const next = run.trace.find(e => e.name === "review-1-2-prepare").result;
    assert.equal(next.mode, change === "declared" ? "incremental" : "full");
    assert.match(next.reason, change === "declared" ? /No verified differences/ :
      change === "exclusions" ? /exclusions changed/ : change === "scope" ? /scope changed/ : /digest changed/);
    if (change === "declared") {
      assert.match(next.material, /No verified differences between these states. This alone admits nothing/);
      assert.match(next.material, /"cache\/log"/);
    }
    const calls = run.trace.filter(e => e.kind === "agent" && e.name.startsWith("review-1-2"));
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.ok(call.brief.includes(next.material));
      assert.ok(call.brief.includes("Ignored cache exclusions from the digest: " + JSON.stringify(next.reference.exclusions)));
      assert.match(call.brief, /Verify admitted fixes/);
    }
    assert.equal(run.trace.some(e => e.kind === "ask"), false);
    assert.ok(run.journal.has("commit-1-2"));
  });
}

test("v3 replays the recorded patch, then reviews in full when its tree is lost", async (t) => {
  const run = await taskReview(t);
  Object.assign(run.script, revise("review-1-1"), revise("review-1-2", "Missing report header"), {
    "worker-1-2": () => {
      writeFileSync(join(run.worktree, "message"), "hello  \n");
      return repaired;
    },
    "worker-1-3": repaired,
  }, council("review-1-3"));
  await run.run({ after: "review-1-2-prepare" });
  const { material, reference, mode } = run.trace.at(-1).result;
  assert.equal(mode, "incremental");
  assert.match(material, /\+hello  \nEnd patch/);
  assert.match(material, /Cumulative statistics[\s\S]*create mode 100644  new.txt/);
  assert.doesNotMatch(material, /\+abc/);
  rmSync(join(run.root, "repo/.git/objects", reference.tree.slice(0, 2), reference.tree.slice(2)));
  await run.run();
  for (const role of ["member-1", "member-2", "synthesis"]) {
    const calls = run.trace.filter(e => e.name === "review-1-2-" + role);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].brief.includes(material));
    assert.match(calls[0].brief, /Major and blocker findings remain admissible anywhere/);
  }
  assert.match(run.trace.find(e => e.name === "worker-1-3").brief, /Missing report header/);
  const third = run.trace.find(e => e.name === "review-1-3-prepare").result;
  assert.equal(third.previous.round, "review-1-2");
  assert.equal(third.mode, "full");
  assert.match(third.reason, /tree or object unavailable/);
  assert.match(third.material, /-old/);
  assert.ok(run.journal.has("commit-1-3"));
});

test("a failed v3 capture supersedes older trees and a later full review can start a repair", async (t) => {
  const run = await taskReview(t);
  Object.assign(run.script, revise("review-1-1"), revise("review-1-2"), revise("review-1-3"), {
    "worker-1-2": () => {
      symlinkSync("message", join(run.worktree, "link"));
      return repaired;
    },
    "worker-1-3": () => {
      rmSync(join(run.worktree, "link"));
      return repaired;
    },
    "worker-1-4": repaired,
  }, council("review-1-4"));
  await run.run();
  const prepare = (n: number) => run.trace.find(e => e.name === `review-1-${n}-prepare`).result;
  assert.ok(prepare(1).reference);
  assert.equal(prepare(2).reference, null);
  assert.equal(prepare(3).previous.round, "review-1-2");
  assert.equal(prepare(3).mode, "full");
  assert.match(prepare(3).reason, /Previous capture unavailable/);
  assert.equal(prepare(4).previous.round, "review-1-3");
  assert.equal(prepare(4).mode, "incremental");
  assert.equal(run.trace.filter(e => e.kind === "agent" && e.name.startsWith("review-")).length, 12);
});

test("a conflict, new run, discard and reselection keep the first and closing reviews full", async (t) => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Write hello");
  const workflow = await loadWorkflow("../ralph.ts", 3);
  const input = { repo, worktree, spec: "hello.md" };
  const dispatch = (select: string | null, changes: object[] = []) => () => {
    writeFileSync(join(worktree, ".ralph/hello.dispatch.json"), JSON.stringify({
      changes, select, reason: "Greeting", acceptance: task.gates, guide: null,
    }));
    return { summary: "Greeting" };
  };
  const greet = () => {
    writeFileSync(join(worktree, "message"), "hello\n");
    return repaired;
  };
  const first = harness(workflow, { ...input, maxCycles: 1 }, {
    "dispatcher-1": dispatch(task.id, [{ kind: "add", task, reason: "Greeting" }]),
    "worker-1-1": greet,
    ...revise("review-1-1"),
    "worker-1-2": greet,
    ...council("review-1-2"),
    "review-1-2-synthesis": { dispositions: [], conflict: "Incompatible requirements", summary: "Replan" },
  });
  await first.run();
  assert.equal(first.trace.find(e => e.name === "review-1-2-prepare").result.mode, "incremental");
  assert.match(JSON.stringify(first.journal.get("end-1")), /Incompatible requirements/);
  assert.equal(git("rev-parse", "greeting"), git("rev-parse", "main"));

  const next = harness(workflow, { ...input, maxCycles: 3 }, {
    "dispatcher-1": dispatch(task.id),
    "worker-1-1": greet,
    ...revise("review-1-1"),
    "worker-1-2": greet,
    ...council("review-1-2"),
    "review-1-2-member-2": { outcome: "failed", reason: "offline" },
    "review-decide-1-2": { choice: "discard" },
    "dispatcher-2": dispatch(task.id),
    "worker-2-1": greet,
    ...council("review-2-1"),
    "review-2-1-member-2": { scores: { ...scores, scope: 8 }, findings: [], summary: "Reservations" },
    "dispatcher-3": dispatch(null),
    ...council("final-3-review"),
    "final-3-compliance": { verdict: "fulfilled", summary: "OK", obligations: [
      { requirement: "Greeting", source: "hello.md", status: "fulfilled", evidence: "message" },
    ] },
  });
  assert.equal((await next.run()).outcome, "complete");
  const event = (name: string) => next.trace.find(e => e.name === name);
  for (const cycle of [1, 2]) {
    const prepared = event(`review-${cycle}-1-prepare`).result;
    assert.equal(prepared.mode, "full");
    assert.equal(prepared.previous, null);
    assert.equal(prepared.reference.cycle, cycle);
    assert.doesNotMatch(event(`review-${cycle}-1-member-1`).brief, /## Earlier rounds/);
  }
  assert.equal(next.trace.filter(e => e.kind === "ask").length, 1);
  assert.ok(next.journal.has("end-1"));
  assert.match(JSON.stringify(next.journal.get("commit-2-1")), /threshold 10/);
  assert.equal(event("final-3-review-member-3").model.model, "gemini-4-neon");
  const final = event("final-3-review-prepare").result;
  assert.deepEqual(Object.keys(final).sort(), ["before", "material"]);
  assert.match(final.material, /-old\n\+hello/);
});

test("v3 budgets composed repair messages and preserves recorded delivery on replay", async (t) => {
  const prefix = "review-1-2";
  let member = "", synthesis = "", material = "";
  for (const scenario of ["baseline", "member limit", "member excess", "synthesis limit", "synthesis excess", "referenced"]) {
    await t.test(scenario, async (t) => {
      const run = await taskReview(t);
      const pad = (before: string, size: number) => "🐈" + "x".repeat(size - before.length - 2);
      const work = scenario.startsWith("member") ? pad(member, scenario === "member limit" ? 120_000 : 120_001) : "";
      const summary = scenario.startsWith("synthesis") ? pad(synthesis, scenario === "synthesis limit" ? 120_000 : 120_001)
        : scenario === "referenced" ? "x".repeat(120_000) : "";
      Object.assign(run.script, revise("review-1-1"), council(prefix), {
        "worker-1-2": () => {
          writeFileSync(join(run.worktree, " new.txt"), "abc\n" + "delta".repeat(1000) + "\n");
          return { ...repaired, work: repaired.work + work };
        },
        "review-1-2-member-2": { scores, summary: "Greeting verified" + summary, findings: [] },
        "review-decide-1-2": { choice: "stop" },
      });
      await run.run({ after: prefix + "-prepare" });
      const saved = run.trace.at(-1).result;
      if (scenario !== "baseline") {
        for (const step of ["member-1", "member-2", "check"]) {
          const boundary = { after: prefix + "-" + step };
          assert.deepEqual(await run.run(boundary), { paused: boundary });
        }
      }
      await run.run();
      const calls = run.trace.filter(e => e.kind === "agent" && e.name.startsWith(prefix));
      assert.equal(calls.length, 3);
      const [first, second, judge] = calls.map(e => e.brief.replaceAll(run.root, "_".repeat(run.root.length)));
      assert.equal(first, second);
      assert.ok(first.includes(saved.material) && first.length <= 120_000);
      assert.equal(saved.mode, scenario === "member excess" ? "full" : "incremental");
      if (scenario === "baseline") {
        member = first;
        synthesis = judge;
        material = saved.material;
        assert.ok(material.includes("delta".repeat(1000)));
      } else if (scenario === "member excess") {
        assert.match(saved.reason, /budget/);
        assert.doesNotMatch(first, /Begin patch|deltadelta/);
        assert.ok(first.includes(repaired.work + work));
      } else if (scenario === "member limit") {
        assert.equal(first.length, 120_000);
        assert.equal(first.replace(work, ""), member);
      } else if (scenario === "referenced") {
        assert.deepEqual(run.journal.get(prefix + "-check"), { mutated: false });
        assert.ok(judge.length < 120_000);
        assert.ok(referencedText(calls[2].brief).includes("Greeting verified" + summary));
        assert.ok(run.journal.has("commit-1-2"));
      } else {
        assert.equal(first, member);
        assert.equal(saved.material, material);
        if (scenario === "synthesis limit") {
          assert.equal(judge.length, 120_000);
          assert.equal(judge.replace(summary, ""), synthesis);
        } else {
          assert.ok(judge.length <= 120_000);
          assert.ok(judge.startsWith(synthesis.split(material)[0].replace("Greeting verified", "Greeting verified" + summary)));
          assert.doesNotMatch(judge, /Begin patch|deltadelta/);
          for (const part of ["omitted for size", "incremental", "review-1-1", prefix, '["cache"]',
            `git diff ${saved.reference.head} --`, "git ls-files --others --exclude-standard",
            "git ls-files --others --ignored --exclude-standard"]) assert.ok(judge.includes(part), part);
        }
      }
    });
  }
});

test("v3 keeps checkout access when Git warns on the oversized diff summary", async (t) => {
  const run = await taskReview(t);
  const worker = run.script["worker-1-1"];
  assert.ok(typeof worker === "function");
  run.script["worker-1-1"] = () => {
    writeFileSync(join(run.worktree, "message"), "patch".repeat(8000));
    worker({ name: "worker-1-1" });
    return { ...repaired, work: "claim".repeat(17000) };
  };
  writeFileSync(join(run.root, "git"), `#!/bin/sh
case " $* " in *" diff --shortstat "*) echo "warning: summary unavailable" >&2 ;; esac
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
  process.env.PATH = `${run.root}:${process.env.PATH}`;
  await run.run();
  const { mode, material, reference } = run.prepared();
  assert.equal(mode, "full");
  assert.match(material, /Diff summary.*unavailable/);
  assert.ok(material.includes(`git diff ${reference.head} --`));
  assert.doesNotMatch(material, /patchpatch/);
});

function referencedText(message: string) {
  const path = JSON.parse(message.match(/local file (".*")\./)![1]);
  const text = readFileSync(path, "utf8");
  assert.ok(message.includes(B.digest(text)));
  return text;
}

test("v3 replaces an oversized diff and sends the remaining brief by reference when needed", async (t) => {
  const run = await taskReview(t);
  Object.assign(run.script, revise("review-1-1"), {
    "worker-1-2": () => {
      writeFileSync(join(run.worktree, "message"), "patch".repeat(8000));
      return { ...repaired, work: "claim".repeat(17000) };
    },
    ...revise("review-1-2", "Still missing"),
    "worker-1-3": { ...repaired, work: "claim".repeat(25000) },
  });
  Object.assign(run.script, council("review-1-3"));
  await run.run({ after: "review-1-3-brief" });
  await run.run();
  const saved = run.trace.find(e => e.name === "review-1-2-prepare").result;
  assert.equal(saved.mode, "full");
  assert.match(saved.material, /Diff summary.*1 file changed/);
  assert.doesNotMatch(saved.material, /patchpatch|Begin patch/);
  for (const part of ['" new.txt"', '" report.csv"', '["cache"]', `git diff ${saved.reference.head} --`])
    assert.ok(saved.material.includes(part));
  const members = run.trace.filter(e => e.name?.startsWith("review-1-3-member-"));
  assert.equal(members.length, 2);
  assert.equal(members[0].brief, members[1].brief);
  assert.ok(members[0].brief.length < 120_000);
  assert.ok(referencedText(members[0].brief).includes("claim".repeat(25000)));
  assert.ok(run.journal.has("commit-1-3"));
});

test("v3 checks the whole member message even when both comparison artifacts fit exactly", async (t) => {
  const run = await taskReview(t);
  // Deleting empty base files fills the inventory without a hash-object process per file.
  const paths = Array.from({ length: 390 }, (_, i) => String(i).padStart(3, "0"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: run.worktree, encoding: "utf8" });
  const oid = run.git("rev-parse", "HEAD:message");
  const entry = { oldMode: "100644", oldOid: oid, mode: "000000", oid };
  const inventory = JSON.stringify([...paths, "message"].map(path => [path, entry]));
  for (let i = 0; i < 60_000 - inventory.length; i++) paths[i % paths.length] += "x";
  for (const path of paths) writeFileSync(join(run.worktree, path), "");
  git("add", "--", ...paths);
  git("commit", "-qm", "Seed empty files");
  Object.assign(run.script, revise("review-1-1"), {
    "worker-1-2": () => {
      git("rm", "-q", "--", ...paths);
      const file = join(run.worktree, "message");
      writeFileSync(file, "new\n");
      const patch = git("diff", "--full-index", run.prepared().reference.tree, "--", ...paths, "message");
      writeFileSync(file, "new" + "x".repeat(60_000 - patch.length) + "\n");
      return { ...repaired, work: "w".repeat(55000) };
    },
  });
  await run.run({ after: "review-1-2-prepare" });
  const saved = run.trace.at(-1).result;
  const result = await treeDelta(run.worktree, run.prepared().reference.tree, saved.reference.tree);
  assert.ok(result.mode === "incremental", result.reason);
  assert.equal(result.delta.length, 60_000);
  assert.equal(result.inventory.length, 60_000);
  assert.equal(saved.mode, "full");
  assert.match(saved.reason, /member message exceeds/);
  assert.doesNotMatch(saved.material, /Begin patch/);
});

test("worker escalates twice on the original thread and replays each change once", async t => {
  const run = await taskReview(t);
  Object.assign(run.script, revise("review-1-1"), revise("review-1-2"), revise("review-1-3"),
    { "worker-1-2": repaired, "worker-1-3": repaired, "worker-1-4": repaired }, council("review-1-4"));
  await run.run({ after: "effort-1-1" });
  assert.equal(run.journal.get("effort-1-1"), "medium");
  assert.ok(!run.journal.has("worker-1-2"));
  await run.run({ after: "effort-1-2" });
  assert.equal(run.journal.get("effort-1-2"), "high");
  await run.run();
  assert.ok(run.journal.has("commit-1-4"));
  assert.equal(readFileSync(join(run.root, "t3.calls"), "utf8"), "reasoningEffort=medium\nreasoningEffort=high\n");
  for (const call of run.trace.filter(e => e.name?.startsWith("worker-"))) {
    assert.equal(call.result.thread.threadId, "worker-1-1");
  }
});

test("an unconfirmed T3 change pauses before dispatching the repair", async t => {
  const run = await taskReview(t);
  Object.assign(run.script, revise("review-1-1"), { "worker-1-2": repaired }, council("review-1-2"));
  writeFileSync(join(run.root, "t3"), "#!/bin/sh\necho '{}'\n");
  await assert.rejects(run.run(), /did not confirm/);
  assert.ok(!run.journal.has("worker-1-2"));
  installFakeCli(run.root);
  await run.run();
  assert.ok(run.journal.has("commit-1-2"));
});

test("architecture delivers a large prior memo to both authors and the judge across a pause", async t => {
  const { repo, git } = checkout(t);
  const memo = "Prior context\n".repeat(9500) + "End of memo";
  writeFileSync(join(repo, "memo.md"), memo);
  writeFileSync(join(repo, "decision.md"), "Decide how to deliver the greeting.");
  git("add", ".");
  git("commit", "-qm", "Inputs");
  const author = ({ name }: { name: string }) => {
    const label = name === "plan-1" ? "claude-opus-5-5" : "gpt-6-3-astra";
    writeFileSync(join(repo, ".architecture/decision", name + "-" + label + ".md"), "Plan");
    return { summary: "Plan", questions: [] };
  };
  const run = harness(await loadWorkflow("../architecture.ts"), { repo, decision: "decision.md", previous: "memo.md" }, {
    "plan-1": author, "plan-2": author, "cross-1": { findings: [], summary: "OK" },
    "cross-2": { findings: [], summary: "OK" },
  });
  await run.run({ after: "plan-1-brief" });
  await run.run({ before: "judge" });
  for (const name of ["plan-1", "plan-2", "judge"]) {
    const message = run.journal.get(name + "-brief") as string;
    assert.ok(message.length < 120_000);
    const original = referencedText(message);
    assert.ok(original.includes(memo));
    assert.ok(original.includes("Decide how to deliver the greeting."));
  }
  assert.equal(git("status", "--porcelain"), "");
});

test("a v2 council gets the same intact file when the composed first review exceeds T3's limit", async t => {
  const { repo } = checkout(t);
  const spec = "Write hello.\n" + "A".repeat(75000);
  writeFileSync(join(repo, "hello.md"), spec);
  const run = harness(await loadWorkflow("../ralph.ts", 2), { repo, spec: "hello.md", maxCycles: 1 }, {
    "dispatcher-1": ({ workspace }) => {
      writeFileSync(join(workspace!.worktreePath, ".ralph/hello.dispatch.json"), JSON.stringify({
        changes: [{ kind: "add", task, reason: "Greeting" }],
        select: task.id, reason: "Greeting", acceptance: null, guide: null,
      }));
      return { summary: "Greeting" };
    },
    "worker-1-1": ({ workspace }) => {
      writeFileSync(join(workspace!.worktreePath, "message"), "hello\n" + "b".repeat(48000) + "\n");
      return repaired;
    },
    ...council("review-1-1"),
  });
  await run.run();
  const message = run.trace.find(e => e.name === "review-1-1-member-1").brief;
  assert.equal(run.trace.find(e => e.name === "review-1-1-member-2").brief, message);
  assert.ok(message.length < 120_000);
  const full = referencedText(message);
  assert.ok(full.includes(spec) && full.includes("b".repeat(48000)));
  assert.ok(run.journal.has("commit-1-1"));
});

for (const retry of ["success", "timeout", "changed"]) {
  test(`v3 final council deadline retries acceptance and full review once: ${retry}`, async t => {
    const run = await finalPhase(t, { acceptance: [{ id: "text", command: "echo check >> runs.csv" }] });
    run.script["final-1-review-synthesis"] = deadline;
    Object.assign(run.script, council("final-1-retry-review"));
    if (retry === "timeout") run.script["final-1-retry-review-synthesis"] = deadline;
    run.script["final-decide-1"] = { choice: "stop" };
    await run.run({ after: "final-1-review-check" });
    if (retry === "changed") writeFileSync(join(run.worktree, "message"), "different");
    const result = await run.run();
    assert.equal(run.journal.has("final-1-retry-review-member-1"), retry !== "changed");
    assert.equal(run.journal.has("final-decide-1"), retry !== "success");
    assert.equal(run.journal.has("final-1-gaps"), false);
    if (retry === "timeout") assert.match(result.stopped, /synthesis: .*after 1h/);
    if (retry === "success") {
      assert.equal(result.outcome, "complete");
      assert.equal(readFileSync(join(run.worktree, "runs.csv"), "utf8"), "check\ncheck\n");
    }
  });
}

async function finalPhase(
  t: TestContext,
  { acceptance = [{ id: "text", command: "grep -x old message" }], review = true, version = 3 }:
    { acceptance?: B.Gate[], review?: boolean, version?: number } = {},
) {
  const { root, repo, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, ".git/info/exclude"), "*.csv\n");
  writeFileSync(join(repo, "hello.md"), "Keep the old message and verify it with grep.");
  const script: Parameters<typeof harness>[2] = {
    "dispatcher-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.dispatch.json"), JSON.stringify({
        changes: [], select: null, reason: "Done", acceptance, guide: null,
      }));
      return { summary: "Done" };
    },
    ...council("final-1-review"),
    "final-1-compliance": { verdict: "fulfilled", summary: "OK", obligations: [
      { requirement: "Keep the old message", source: "hello.md", status: "fulfilled", evidence: "text" },
    ] },
  };
  const run = harness(await loadWorkflow("../ralph.ts", version), { repo, worktree, spec: "hello.md", review, maxCycles: 1 }, script);
  return { ...run, script, worktree, git };
}

test("v3 compliance gets the verified command, directory, revision and bounded result without review", async (t) => {
  const run = await finalPhase(t, { review: false, acceptance: [
    { id: "text", cwd: ".ralph", command: "grep -x old ../message && printf '%0800d summary' 1" },
  ] });
  assert.equal((await run.run()).outcome, "complete");
  const brief = run.trace.find(e => e.name === "final-1-compliance").brief;
  assert.ok(brief.includes(run.git("rev-parse", "greeting")));
  const record = JSON.parse(brief.split("\n").find((row: string) => row.startsWith('{"id":"text"')));
  assert.deepEqual(record, {
    id: "text", command: "grep -x old ../message && printf '%0800d summary' 1",
    cwd: ".ralph", exit: 0, status: "pass", ms: 0, tail: "0".repeat(591) + "1 summary",
  });
  assert.match(brief, /instead of rerunning/);
  assert.match(brief, /inconclusive[\s\S]+verdict "blocked"/);
});

test("v3 withholds stale acceptance evidence and preserves edits made after a pause", async (t) => {
  const run = await finalPhase(t, { review: false });
  await run.run({ after: "final-1-acceptance" });
  writeFileSync(join(run.worktree, "message"), "changed\n");
  run.script["final-decide-1"] = { choice: "stop" };
  assert.match((await run.run()).stopped, /checkout changed after acceptance/);
  assert.equal(readFileSync(join(run.worktree, "message"), "utf8"), "changed\n");
  assert.ok(!run.journal.has("final-1-compliance"));
  assert.ok(!run.journal.has("final-1-gaps"));
});

test("v3 an acceptance timeout needs a decision, a failed assertion goes to the dispatcher", async (t) => {
  for (const timeout of [true, false]) await t.test(timeout ? "timeout" : "failure", async (t) => {
    const run = await finalPhase(t, { acceptance: [
      timeout ? { id: "text", command: "sleep 2", timeoutMs: 50 } : { id: "text", command: "exit 1" },
    ] });
    run.script["final-decide-1"] = { choice: "stop" };
    await run.run();
    assert.equal(run.journal.has("final-decide-1"), timeout);
    assert.equal(run.journal.has("final-1-gaps"), !timeout);
    assert.ok(!run.journal.has("final-1-compliance"));
  });
});

test("v3 passing acceptance neither masks a compliance gap nor turns a blocked check into one", async (t) => {
  for (const verdict of ["blocked", "gaps"]) await t.test(verdict, async (t) => {
    const run = await finalPhase(t, { review: false });
    const evidence = verdict === "blocked" ? "Independent check inconclusive" : "Missing required documentation";
    run.script["final-1-compliance"] = {
      verdict, summary: evidence, obligations: [{ requirement: "Docs", source: "hello.md", status: "gap", evidence }],
    };
    run.script["final-decide-1"] = { choice: "stop" };
    await run.run();
    assert.equal(run.journal.has("final-decide-1"), verdict === "blocked");
    assert.equal(run.journal.has("final-1-gaps"), verdict === "gaps");
  });
});

test("v3 verifies independently when final reviewers regenerate ignored files", async t => {
  const run = await finalPhase(t);
  await run.run({ after: "final-1-review-check" });
  writeFileSync(join(run.worktree, "report.csv"), "changed");
  assert.equal((await run.run()).outcome, "complete");
  assert.doesNotMatch(run.trace.find(e => e.name === "final-1-compliance").brief, /instead of rerunning/);
});

test("v3 asks about an unavailable acceptance executable", async t => {
  const run = await finalPhase(t, { acceptance: [{ id: "missing", command: "./missing-check" }] });
  run.script["final-decide-1"] = { choice: "stop" };
  assert.match((await run.run()).stopped, /exit 127/);
  assert.ok(!run.journal.has("final-1-gaps"));
});

for (const boundary of ["evidence", "compliance"]) {
  test(`v3 rejects stale ignored output after final ${boundary} without erasing edits`, async t => {
    const run = await finalPhase(t, { review: false });
    await run.run({ after: `final-1-${boundary}` });
    writeFileSync(join(run.worktree, "report.csv"), "changed");
    if (boundary === "evidence") writeFileSync(join(run.worktree, "message"), "edited");
    run.script["final-decide-1"] = { choice: "stop" };
    assert.match((await run.run()).stopped, /changed after acceptance/);
    if (boundary === "evidence") assert.equal(readFileSync(join(run.worktree, "message"), "utf8"), "edited");
    assert.equal(run.trace.find(e => e.kind === "ask").choices.some(c => c.value === "accept"), boundary === "compliance");
  });
}

test("v3 sends only demonstrated failures to the dispatcher when another check timed out", async t => {
  const run = await finalPhase(t, { acceptance: [
    { id: "slow", command: "sleep 2", timeoutMs: 50 }, { id: "broken", command: "exit 1" },
  ] });
  await run.run();
  const gaps = JSON.stringify(run.journal.get("final-1-gaps"));
  assert.match(gaps, /Acceptance broken: fail/);
  assert.doesNotMatch(gaps, /Acceptance slow/);
});

test("v3 lets a person route an acceptance hang to the dispatcher", async t => {
  const run = await finalPhase(t, { acceptance: [{ id: "slow", command: "sleep 2", timeoutMs: 50 }] });
  run.script["final-decide-1"] = { choice: "replan", reason: "Investigate a deadlock" };
  await run.run();
  assert.match(JSON.stringify(run.journal.get("final-1-gaps")), /Investigate a deadlock/);
});

for (const [cwd, command, failure] of [
  [".", "./message", "fail (exit 126)"],
  ["removed-package", "true", "error (exit null)"],
]) {
  test(`v3 offers replan for an acceptance execution failure in ${cwd}`, async t => {
    const run = await finalPhase(t, { acceptance: [{ id: "cli", cwd, command }] });
    run.script["final-decide-1"] = { choice: "replan", reason: "Check branch changes" };
    await run.run();
    const gaps = JSON.stringify(run.journal.get("final-1-gaps"));
    assert.match(gaps, /Check branch changes/);
    assert.ok(gaps.includes(failure));
  });
}

for (const after of ["final-1-compliance", "final-1-check"]) {
  test(`v3 records compliance failure and honors explicit override for ignored changes after ${after}`, async t => {
    const run = await finalPhase(t);
    run.script["final-1-compliance"] = deadline;
    run.script["final-decide-1"] = { choice: "accept", reason: "Reviewed outputs" };
    await run.run({ after });
    writeFileSync(join(run.worktree, "report.csv"), "new output");
    const result = await run.run();
    assert.equal(result.outcome, "complete");
    const { problems } = run.trace.find(e => e.kind === "ask").data;
    assert.deepEqual(result.final.problems, problems);
    assert.ok(problems.some(p => p.includes(deadline.reason)));
    assert.equal(problems.some(p => p.includes("ignored files changed")), after === "final-1-compliance");
  });
}

test("Ralph 4 plans once, commits in dependency order, reviews batches and replays a high-risk repair", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const tasks = [
    { ...task, id: "second", dependsOn: ["hello"], gates: [{ id: "file", command: "test -f second" }] },
    task,
    { ...task, id: "last", dependsOn: ["second"], gates: [{ id: "file", command: "test -f last" }] },
  ];
  const ids = tasks.map(t => t.id);
  const worker = (file: string, text: string) => () => {
    writeFileSync(join(worktree, file), text);
    return { status: "complete", work: file, remaining: [] };
  };
  const verified = { verdict: "gaps", summary: "Missing hint", obligations: [
    { requirement: "Greeting", source: "Greeting", status: "fulfilled", evidence: "message" },
    { requirement: "Show hint", source: "UI", status: "gap", evidence: "No hint", unchangedMinor: 1 },
  ] };
  const current = await loadWorkflow("../ralph.ts");
  assert.equal(current.version, 4);
  const run = harness(current, { repo, worktree, spec: "hello.md" }, {
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: tasks.map(task => ({ kind: "add", reason: "Greeting", task })),
        acceptance: [...task.gates, ...tasks[2].gates], guide: null, reason: "Greeting", select: "hello",
        obligations: [{ requirement: "Greeting", source: "Greeting", tasks: ids }],
        assignments: ids.map(id => ({ id, component: "cli", highRisk: id === "last" })),
        checkpoints: [{ gate: "text", after: ["hello"] }],
      }));
      return { summary: "ready" };
    },
    "task-1-worker-1": worker("message", "hello\n"),
    "task-2-worker-1": () => {
      const result = worker("second", "ok")();
      git("-C", worktree, "add", "second");
      git("-C", worktree, "commit", "-qm", "premature worker commit");
      return result;
    },
    ...council("batch-2-1"),
    "task-3-worker-1": worker("last", "bad"),
    ...council("batch-3-1"),
    "batch-3-1-member-1": { scores, summary: "incorrect", findings: [
      { severity: "major", dimension: "correctness", claim: "incorrect output", evidence: "last" },
      { severity: "major", dimension: "completeness", claim: "Missing hint", evidence: "last" },
      { severity: "minor", dimension: "scope", claim: "Check integration", evidence: "second and last" },
    ] },
    "batch-3-1-synthesis": { summary: "fix", conflict: null, dispositions: [
      { id: "m1-1", decision: "include", classification: "scoped-defect", requirement: "Greeting", reason: "wrong output" },
      { id: "m1-2", decision: "discard", classification: "scoped-defect", requirement: "Show hint",
        reason: "Already visible in help", followUp: "Missing hint", deferredMinor: true },
      { id: "m1-3", decision: "discard", classification: "out-of-scope", requirement: null, reason: "Outside this batch" },
    ] },
    "batch-3-1-member-3": { scores, summary: "ok", findings: [] },
    "batch-3-1-repair-worker-1": worker("last", "good"),
    ...council("batch-3-2"),
    "batch-3-2-member-3": { scores, summary: "ok", findings: [] },
    ...council("final-4-1"),
    "final-4-1-compliance": verified,
    "final-4-1-deviations": { choice: "accept", reason: "Help is sufficient" },
  });
  await run.run({ after: "batch-3-1-repair-commit" });
  assert.deepEqual(await run.run({ after: "final-4-1-deviations" }), { paused: { after: "final-4-1-deviations" } });
  assert.match(run.trace.find(e => e.kind === "ask").data.reason, /Missing hint.*Already visible in help/);
  const result = await run.run();
  assert.equal(JSON.parse(readFileSync(B.fileOf(worktree, "hello"), "utf8")).discardedFindings, undefined);
  assert.match(result.final.acceptedBy, /Help is sufficient/);
  assert.equal(result.final.compliance.verdict, "gaps");
  assert.equal(result.outcome, "complete");
  assert.match(result.final.review.table, /Round 1/);
  assert.doesNotMatch(run.journal.get("batch-3-1-prepare"), /\+hello/);
  assert.match(run.journal.get("final-4-1-prepare"), /\+hello/);
  const metrics = measure({ version: 4, runId: "test", entries: run.trace });
  assert.deepEqual(metrics.batches, { committedTasks: 3, reviewRounds: 4, completedRepairs: 1 });
  assert.equal(metrics.usage.find(g => g.role === "worker")?.steps, 4);
  assert.equal(run.journal.has("batch-2-1-synthesis"), false);
  assert.deepEqual(run.journal.get("batch-2-1-acceptance").gates.map(g => g.id), ["text"]);
  assert.equal(run.trace.find(e => e.name === "batch-3-1-repair-worker-1").thread.threadId, "task-3-worker-1");
  assert.match(run.journal.get("batch-3-2-prepare"), /\+good/);
  assert.doesNotMatch(run.journal.get("batch-3-2-prepare"), /\+hello/);
  assert.equal(git("-C", worktree, "rev-list", "--count", "main..HEAD"), "4");
});

test("Ralph 4 keeps discarded findings and reviews only the repair after a final replan and replay", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting and help");
  const plan = (next: typeof task) => () => {
    writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
      changes: [{ kind: "add", reason: "Greeting", task: next }],
      acceptance: task.gates, guide: null, reason: "Greeting", select: next.id,
      obligations: [{ requirement: "Greeting and help", source: "Spec", tasks: [next.id] }],
      assignments: [{ id: next.id, component: "cli", highRisk: false }],
    }));
    return { summary: "ready" };
  };
  const write = (file: string) => () => {
    writeFileSync(join(worktree, file), "hello\n");
    return { status: "complete", work: file, remaining: [] };
  };
  const help = { requirement: "Help", source: "Spec", status: "gap", evidence: "Missing help file" };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md" }, {
    "planner-1": plan(task), "task-1-worker-1": write("message"),
    ...council("final-1-1"),
    "final-1-1-member-1": { scores, summary: "Suggestion", findings: [
      { severity: "minor", dimension: "scope", claim: "Use uppercase", evidence: "Lowercase greeting" },
    ] },
    "final-1-1-compliance": { verdict: "gaps", summary: "Missing help", obligations: [help] },
    "planner-2": plan({ ...task, id: "help", gates: [{ id: "help", command: "test -f help" }] }),
    "task-2-worker-1": write("help"),
    ...council("final-2-1"),
    "final-2-1-compliance": { verdict: "fulfilled", summary: "ok", obligations: [
      { ...help, status: "fulfilled", evidence: "help exists" },
    ] },
  });
  await run.run({ before: "planner-2" });
  const saved = JSON.parse(readFileSync(B.fileOf(worktree, "hello"), "utf8"));
  assert.equal(saved.discardedFindings[0].reason, "The requested greeting is lowercase");
  assert.equal(saved.discardedFindings[0].head, git("rev-parse", "greeting"));
  assert.equal((await run.run()).outcome, "complete");
  assert.match(run.journal.get("final-1-1-prepare"), /b\/message/);
  assert.match(run.journal.get("final-2-1-prepare"), /b\/help/);
  assert.doesNotMatch(run.journal.get("final-2-1-prepare"), /b\/message/);
  assert.match(run.trace.find(e => e.name === "final-2-1-member-1").brief, /Missing help file/);
});
