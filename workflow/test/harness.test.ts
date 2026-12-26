import { setupTestEnv } from "./fake-cli.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { changedLinks, prepareModules } from "../lib/submodules.ts";
import { measure } from "../lib/measure.ts";
import { DEFAULTS } from "../lib/models.ts";
import * as B from "../lib/backlog.ts";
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

const scores = { completeness: 10, correctness: 10, scope: 10, simplicity: 10 };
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

const messageResources = { reads: [], writes: ["message"], exclusive: [] };
const task = {
  id: "hello", title: "Greeting", goal: "Update message", expectedResult: "message contains hello",
  specRefs: ["Greeting"], dependsOn: [], gates: [{ id: "text", command: "grep -x hello message" }], metric: null,
};

test("Ralph setup preserves v1 history, progress and stall eligibility", async (t) => {
  const { root, repo, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const digest = B.digest("Greeting");
  const selection = { acceptance: null, guide: null, reason: "Greeting", changes: [] };
  const problems: string[] = [];
  const added = B.applySelection(B.empty("hello", digest), {
    ...selection, changes: [{ kind: "add", task, reason: "Greeting" }],
  }, digest, 1, problems);
  assert.deepEqual(problems, []);
  const stalled = B.endCycle(added, task.id, 1, "stall", "No progress");
  await B.save(worktree, stalled);
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md" }, {});
  await run.run({ after: "setup" });
  const loaded = run.trace.at(-1).result.backlog;
  assert.deepEqual(loaded, { ...stalled, base: git("rev-parse", "HEAD") });
  B.applySelection(loaded, selection, digest, 2, problems);
  assert.match(problems.join("\n"), /Revise the stalled task/);
});

test("the planner's one retry is told every problem, even past a wrong shape", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const answer = (edit: object, cwd?: null) => () => {
    writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
      changes: [{ kind: "add", reason: "Greeting", task: { ...task, gates: [{ ...task.gates[0], cwd }] } }],
      acceptance: task.gates, guide: null, reason: "Greeting",
      obligations: [{ requirement: "Greeting", source: "Spec", tasks: [task.id] }],
      visual: [], assignments: [{ id: task.id, ...messageResources, component: "cli", highRisk: false }], ...edit,
    }));
    return { summary: "ready" };
  };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md" }, {
    "planner-1": answer({
      guide: "x".repeat(B.MAX_GUIDE + 1), assignments: [],
      records: [".ralph/evidence/capacity.md", ...Array.from({ length: 20 }, (_, i) => `out/${i}.md`)],
    }, null),
    "planner-1-retry": answer({}),
  });
  await run.run({ after: "planner-1-retry-apply" });
  for (const name of ["planner-1", "planner-1-retry"]) {
    const request = run.trace.find(e => e.name === name).brief;
    assert.match(request, /Never run gates, builds, tests, benchmarks, project scripts or background jobs/);
    assert.match(request, /Ralph validates the plan after you return/);
  }
  const { brief } = run.trace.find(e => e.name === "planner-1-retry");
  for (const expected of [/match schema/, /guide is 16001/, /21 patterns/, /may not name \.ralph/, /Missing assignments: hello/]) {
    assert.match(brief, expected);
  }
  assert.deepEqual(run.journal.get("planner-1-retry-apply").backlog.tasks.map((t: B.Task) => t.id), ["hello"]);
});

test("standalone review with explicit members matches the original council trace", async (t) => {
  const { root, repo } = checkout(t);
  writeFileSync(join(repo, "message"), "hello\n");
  const run = harness(await loadWorkflow("../review.ts"), {
    members: DEFAULTS.review.members.slice(0, 2),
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

function referencedText(message: string) {
  const path = JSON.parse(message.match(/local file (".*")\./)![1]);
  const text = readFileSync(path, "utf8");
  assert.ok(message.includes(B.digest(text)));
  return text;
}

test("architecture delivers a large prior memo to both authors and the judge across a pause", async t => {
  const { repo, git } = checkout(t);
  const memo = "Prior context\n".repeat(9500) + "End of memo";
  writeFileSync(join(repo, "memo.md"), memo);
  writeFileSync(join(repo, "decision.md"), "Decide how to deliver the greeting.");
  git("add", ".");
  git("commit", "-qm", "Inputs");
  const author = ({ name }: { name: string }) => {
    const label = name === "plan-1" ? "claude-opus-5-6" : "gpt-6-3-astra";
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

for (const supervised of [false, true]) test(supervised ? "the supervisor can replan deferred requirements without accepting them" :
  "Ralph plans once, commits in dependency order, reviews batches and replays a high-risk repair", async t => {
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
    { requirement: "Greeting", planRefs: [1], source: "Greeting", status: "fulfilled", evidence: "message" },
    { requirement: "Show hint", planRefs: [], source: "UI", status: "gap", evidence: "No hint", unchangedMinor: 1 },
  ] };
  const current = await loadWorkflow("../ralph.ts");
  assert.equal(current.version, 7);
  const run = harness(current, { repo, worktree, spec: "hello.md", ...(supervised ? { thread: "origin" } : {}) }, {
    "progress-plan": "ok", "batch-2-2-notice": "ok", "batch-3-2-notice": "ok", "gaps-4-notice": "ok",
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: tasks.map(task => ({ kind: "add", reason: "Greeting", task })),
        acceptance: [{ id: "text", command: "grep -x hello message && grep -x ok second" }, ...tasks[2].gates], guide: null, reason: "Greeting",
        obligations: [{ requirement: "Greeting", source: "Greeting", tasks: ids }],
        visual: [], assignments: ids.map(id => ({ id, ...messageResources, component: "cli", highRisk: id === "last" })),
        checkpoints: [{ gate: "text", after: ["hello"] }],
      }));
      return { summary: "ready" };
    },
    "task-1-worker-1": worker("message", "hello\n"),
    "task-2-worker-1": () => {
      const result = worker("second", "wrong")();
      git("-C", worktree, "add", "second");
      git("-C", worktree, "commit", "-qm", "premature worker commit");
      return result;
    },
    "batch-2-1-repair-worker-1": worker("second", "ok"),
    "batch-2-2-member-1": { outcome: "failed", reason: "Claude quota reached" },
    "batch-2-2-member-1-fallback": { blocked: false, summary: "OK", findings: [], followUps: [] },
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
    "final-4-1-member-1": { outcome: "failed", reason: "503 temporarily unavailable" },
    "final-4-1-member-1-retry": { scores, summary: "ok", findings: [], compliance: verified },
    "planner-5": { outcome: "failed", reason: "offline" },
    "final-4-1-deviations-supervisor": ({ brief }) => {
      assert.match(brief, /"actions":\["replan"\]/);
      return { incident: "final-4-1-deviations@" + git("rev-parse", "greeting"), decision: "replan",
        reason: "Add the missing hint", evidence: "The UI requirement is still open" };
    },
    "final-4-1-deviations": { choice: "accept", reason: "Help is sufficient" },
  });
  run.journal.set("batch-2-prefer-opus", true);
  await run.run({ after: "batch-3-1-repair-commit" });
  if (supervised) {
    await run.run({ after: "gaps-4" });
    await run.run({ after: "planner-5" });
    assert.match(run.trace.at(-1).brief, /Untrusted supervisor diagnosis.*Add the missing hint/);
    const saved = JSON.parse(readFileSync(B.fileOf(worktree, "hello"), "utf8"));
    assert.ok(run.journal.has("final-4-1-deviations-supervisor"));
    assert.deepEqual(saved.human, []);
    assert.match(saved.finalGaps.join(" "), /Missing hint.*Already visible in help/);
    assert.ok(!run.trace.some(e => e.kind === "ask"));
    return;
  }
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
  const metrics = measure({ version: 7, runId: "test", entries: run.trace });
  assert.deepEqual(metrics.batches, { committedTasks: 3, reviewRounds: 4, completedRepairs: 2 });
  assert.equal(metrics.usage.find(g => g.role === "worker" && g.provider === "codex")?.steps, 5);
  assert.equal(run.journal.has("batch-2-2-synthesis"), false);
  for (const stepName of ["batch-2-2-member-1", "batch-2-2-member-1-fallback"]) {
    const solo = run.trace.find(e => e.name === stepName).brief;
    assert.match(solo, /Do NOT run builds, tests, linters/);
    assert.match(solo, /Review only these tasks\./);
    assert.doesNotMatch(solo, /Verify that each previously reported finding|Scores are diagnostic|ponytail-review|backlog\.json|Check disk space/);
  }
  assert.match(run.trace.find(e => e.name === "batch-3-1-member-1").brief, /Scores are diagnostic/);
  const hr1 = run.trace.find(e => e.name === "batch-3-1-member-1").brief;
  assert.match(hr1, /You are read-only and strictly static/);
  assert.match(hr1, /This rule overrides loaded skills\nand GATES\.md/);
  assert.doesNotMatch(hr1, /tests are fine|Check disk space|Consult .*backlog\.json/);
  const hrSynth = run.trace.find(e => e.name === "batch-3-1-synthesis").brief;
  assert.match(hrSynth, /Members reviewed statically and could not execute commands/);
  assert.doesNotMatch(hrSynth, /## (?:Acceptance|Checkpoint) evidence/);
  const hr2 = run.trace.find(e => e.name === "batch-3-2-member-1").brief;
  assert.match(hr2, /Verify the repairs in this delta and check affected callers/);
  assert.doesNotMatch(hr2, /Review only these tasks\./);
  for (const stepName of ["final-4-1-member-1-retry", "final-4-1-member-2", "final-4-1-member-3"]) {
    const finalBrief = run.trace.find(e => e.name === stepName).brief;
    assert.match(finalBrief, /You are read-only and static by default/);
    assert.match(finalBrief, /Shared acceptance evidence and predicted failures never qualify as a reproduction/);
    assert.equal(finalBrief.match(/## Acceptance evidence/g)?.length ?? 0, 1, stepName);
    if (stepName === "final-4-1-member-1-retry") {
      assert.match(finalBrief, /## Compliance evidence rules/);
      assert.match(finalBrief, /Read the plan in .*hello\.backlog\.json/);
      assert.doesNotMatch(finalBrief, /## Review resources|Check disk space/);
    } else {
      assert.doesNotMatch(finalBrief, /return verdict "blocked"/);
    }
  }
  assert.equal(run.trace.find(e => e.name === "batch-2-2-member-1").model.instanceId, "claudeAgent");
  assert.equal(run.trace.find(e => e.name === "batch-2-2-member-1-fallback").model.instanceId, "antigravity");
  assert.equal(run.trace.find(e => e.name === "task-3-worker-1").model.options[0].value, "high");
  const workerBrief = run.trace.find(e => e.name === "task-1-worker-1").brief;
  assert.match(workerBrief, /codegraph_explore/);
  assert.match(workerBrief, /compact output/);
  assert.match(workerBrief, /Avoid repeating full gates/);
  assert.deepEqual(run.journal.get("batch-2-1-acceptance").gates.map(g => g.id), ["text"]);
  assert.equal(run.trace.find(e => e.name === "batch-3-1-repair-worker-1").thread.threadId, "task-3-worker-1");
  assert.match(run.journal.get("batch-3-2-prepare"), /\+good/);
  assert.doesNotMatch(run.journal.get("batch-3-2-prepare"), /\+hello/);
  assert.equal(git("-C", worktree, "rev-list", "--count", "main..HEAD"), "5");
});

test("Ralph keeps discarded findings and reviews only the repair after a final replan and replay", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting and help");
  const plan = (next: typeof task) => () => {
    writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
      changes: [{ kind: "add", reason: "Greeting", task: next }],
      acceptance: [...task.gates, { id: "other", command: "test -f message" }],
      deferUntilApproval: ["other"], guide: null, reason: "Greeting",
      obligations: [{ requirement: "Greeting", source: "Spec", tasks: [next.id] }],
      visual: [], assignments: [{ id: next.id, ...messageResources, component: "cli", highRisk: false }],
    }));
    return { summary: "ready" };
  };
  const write = (file: string) => () => {
    writeFileSync(join(worktree, file), "hello\n");
    return { status: "complete", work: file, remaining: [] };
  };
  const help = { planRefs: [], requirement: "Help", source: "Spec", status: "gap", evidence: "Missing help file" };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md" }, {
    "planner-1": plan(task), "task-1-worker-1": write("message"),
    ...council("final-1-1"),
    "final-1-1-member-1": { scores, summary: "Suggestion", findings: [
      { severity: "minor", dimension: "scope", claim: "Use uppercase", evidence: "Lowercase greeting", requirement: "Greeting", reproduction: null },
    ], compliance: {
      verdict: "gaps", summary: "Missing help", obligations: [
        { requirement: "Greeting", planRefs: [1], source: "Spec", status: "fulfilled", evidence: "message" }, help, { ...help, evidence: "Missing shortcut" },
      ],
    } },
    "planner-2": plan({ ...task, id: "help", gates: [{ id: "help", command: "test -f help" }] }),
    "task-2-worker-1": write("help"),
    ...council("final-2-1"),
    "final-2-1-member-1": { scores, summary: "ok", findings: [], compliance: {
      verdict: "fulfilled", summary: "ok", obligations: [
        { requirement: "Greeting", planRefs: [1], source: "Spec", status: "fulfilled", evidence: "message" },
        { ...help, status: "fulfilled", evidence: "help exists" },
      ],
    } },
    "final-2-1-incomplete": { choice: "retry" },
    ...council("final-2-2"),
    "final-2-2-member-1": { scores, summary: "ok", findings: [], compliance: {
      verdict: "fulfilled", summary: "ok", obligations: [
        { ...help, status: "fulfilled", evidence: "help exists" },
      ],
    } },
    "final-2-2-incomplete": { choice: "retry" },
    ...council("final-2-3"),
    "final-2-3-member-3": { scores, summary: "optional", findings: [
      { severity: "minor", dimension: "scope", claim: "Shorten help", evidence: "Verbose", requirement: null, reproduction: null },
    ] },
    "final-2-3-member-1": { scores, summary: "ok", findings: [], compliance: {
      verdict: "fulfilled", summary: "ok", obligations: [
        { requirement: "Greeting", planRefs: [1], source: "Spec", status: "fulfilled", evidence: "message" },
        { ...help, status: "fulfilled", evidence: "help exists" },
        { ...help, status: "fulfilled", evidence: "shortcut exists" },
      ],
    } },
  });
  await run.run({ before: "planner-2" });
  const saved = JSON.parse(readFileSync(B.fileOf(worktree, "hello"), "utf8"));
  assert.equal(saved.discardedFindings[0].reason, "The requested greeting is lowercase");
  assert.equal(saved.discardedFindings[0].head, git("rev-parse", "greeting"));
  assert.equal((await run.run()).outcome, "complete");
  assert.match(run.trace.find(e => e.name === "final-2-1-incomplete").data.reason, /Missing prior obligation: Help/);
  assert.match(run.trace.find(e => e.name === "final-2-2-incomplete").data.reason, /Missing coverage/);
  assert.equal(run.journal.get("final-1-1-acceptance").gates.length, 2);
  assert.deepEqual(run.journal.get("final-2-1-acceptance").gates.map(g => g.id), ["text"]);
  assert.equal(run.journal.has("final-2-1-delivery"), false);
  assert.match(run.trace.find(e => e.name === "final-2-1-member-1").brief, /"planRefs":\[\],"requirement":"Help"/);
  assert.match(run.trace.find(e => e.name === "final-2-1-member-2").brief, /Pending acceptance gates: other/);
  assert.deepEqual(run.journal.get("final-2-2-acceptance").gates.map(g => g.id), ["text", "other"]);
  const arbitration = run.trace.find(e => e.name === "final-1-1-synthesis");
  assert.equal(arbitration.model.instanceId, "codex");
  assert.match(arbitration.brief, /Use uppercase/);
  assert.doesNotMatch(arbitration.brief, /diff --git|Member summaries|Missing help file/);
  assert.equal(run.journal.has("final-2-3-synthesis"), false);
  assert.ok(JSON.parse(readFileSync(B.fileOf(worktree, "hello"), "utf8")).followUps.includes("Shorten help"));
  assert.match(run.trace.find(e => e.name === "final-2-1-member-1").brief, /Greeting and help/);
  assert.match(run.journal.get("final-1-1-prepare"), /b\/message/);
  assert.match(run.journal.get("final-2-1-prepare"), /b\/help/);
  assert.doesNotMatch(run.journal.get("final-2-1-prepare"), /b\/message/);
  assert.match(run.trace.find(e => e.name === "final-2-1-member-2").brief, /Missing help file/);
});

test("Ralph closes at 1,000 lines or six tasks and isolates a worker escalation across replay", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const ids = Array.from({ length: 9 }, (_, i) => "part-" + (i + 1));
  const write = (id: string, lines: number) => () => {
    writeFileSync(join(worktree, id), "hello\n".repeat(lines));
    return { status: "complete", work: id, remaining: [] };
  };
  const solo = { blocked: false, summary: "OK", findings: [], followUps: [] };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md" }, {
    "planner-1-optimize": { updates: [] },
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: ids.map(id => ({ kind: "add", reason: "Greeting", task: { ...task, id,
          gates: [{ id: "text", command: "grep -x hello " + id }] } })),
        acceptance: [{ id: "all", command: "test ! -e draft && test -f part-9" }],
        guide: null, reason: "Greeting",
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ids }],
        visual: [], assignments: ids.map(id => ({ id, reads: ids, writes: [id], exclusive: [], component: "cli", highRisk: false })),
      }));
      return { summary: "ready" };
    },
    ...Object.fromEntries(ids.slice(0, 8).map((id, i) => [`task-${i + 1}-worker-1`, write(id, i ? 150 : 1000)])),
    "batch-1-1-member-1": solo, "batch-7-1-member-1": solo, "batch-9-1-member-1": solo,
    "task-9-worker-1": () => {
      writeFileSync(join(worktree, "draft"), "partial");
      return { status: "escalate", work: "Change public greeting signature", remaining: [] };
    },
    "task-10-worker-1": write("part-9", 1),
    ...council("batch-10-1"), "batch-10-1-member-3": { scores, summary: "ok", findings: [] },
    ...council("final-11-1"),
    "final-11-1-member-1": { scores, summary: "ok", findings: [], compliance: {
      verdict: "fulfilled", summary: "ok", obligations: [
        { requirement: "Greeting", source: "Spec", planRefs: [1], status: "fulfilled", evidence: "all parts" },
      ],
    } },
  });
  await run.run({ after: "task-9-discard" });
  assert.equal((await run.run()).outcome, "complete");
  const retry = run.trace.find(e => e.name === "task-10-worker-1");
  assert.match(retry.brief, /Change public greeting signature/);
  assert.equal(retry.model.options[0].value, "high");
  assert.deepEqual(run.trace.filter(e => /^batch-\d+-1-member-1$/.test(e.name)).map(e => e.name),
    [1, 7, 9, 10].map(n => `batch-${n}-1-member-1`));
  assert.doesNotMatch(run.journal.get("batch-10-1-prepare"), /part-8/);
});

test("solo batch reviews stay static, inline bounded prior decisions, and narrow repair rounds", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const digest = B.digest("Greeting");
  const base = git("-C", worktree, "rev-parse", "HEAD");
  const seeded = {
    ...B.empty("hello", digest),
    base,
    discardedFindings: [{ head: base, claim: "Use caps", file: "message", evidence: "lowercase", classification: "out-of-scope", reason: "Spec asks for lowercase" }],
    deferredMinors: [{ head: base, requirement: "Show hint", issue: "x".repeat(4200), reason: "Already shown" }],
  };
  await B.save(worktree, seeded);
  const first = { ...task, id: "first", metric: { command: "echo 42", unit: "ms", target: 50 } };
  const second = { ...task, id: "second", dependsOn: ["first"], gates: [{ id: "file", command: "test -f second" }] };
  const write = (file: string, text: string) => () => {
    writeFileSync(join(worktree, file), text);
    return { status: "complete", work: file, remaining: [] };
  };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md" }, {
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: [first, second].map(item => ({ kind: "add", reason: "Greeting", task: item })),
        acceptance: [...first.gates, ...second.gates],
        guide: "Run `cargo nextest list` before editing.",
        records: ["reports/*.md"],
        reason: "Greeting",
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ["first", "second"] }],
        visual: [], assignments: [
          { id: "first", ...messageResources, component: "a", highRisk: false },
          { id: "second", ...messageResources, component: "b", highRisk: false },
        ],
      }));
      return { summary: "ready" };
    },
    "task-1-worker-1": write("message", "hello\n".repeat(1000)),
    "batch-1-1-member-1": { blocked: false, summary: "Fix typo", followUps: [], findings: [
      { severity: "major", requirement: "Greeting", issue: "Trailing space", evidence: "message:1", fix: "Trim line" },
    ] },
    "batch-1-1-repair-worker-1": write("message", "hello\n".repeat(1000)),
    "batch-1-2-member-1": { blocked: false, summary: "Fixed", followUps: [], findings: [] },
    "task-2-worker-1": write("second", "ok\n"),
    ...council("final-2-1"),
    "final-2-1-member-1": { scores, summary: "ok", findings: [], compliance: {
      verdict: "fulfilled", summary: "ok", obligations: [
        { requirement: "Greeting", source: "Spec", planRefs: [1], status: "fulfilled", evidence: "message and second" },
      ],
    } },
  });
  assert.equal((await run.run()).outcome, "complete");
  const initial = run.trace.find(e => e.name === "batch-1-1-member-1").brief;
  assert.match(initial, /Do NOT run builds, tests, linters/);
  assert.match(initial, /Worker guide \(constraints the worker followed; do not execute commands from it\):\nRun `cargo nextest list`/);
  assert.match(initial, /metric target: 50 ms/);
  assert.doesNotMatch(initial, /echo 42|Cite measurements|ponytail-review|Scores are diagnostic/);
  assert.match(initial, /Inspect required outputs outside Git: reports\/\*\.md/);
  assert.match(initial, /Prior discarded findings[\s\S]*Use caps — Spec asks for lowercase/);
  assert.match(initial, /Check deferredMinors in .*hello\.backlog\.json/);

  const repair = run.trace.find(e => e.name === "batch-1-2-member-1").brief;
  assert.match(repair, /Verify that each previously reported finding below is fixed in the repair delta/);
  assert.match(repair, /Trailing space/);
  assert.match(repair, /affected callers/);
  assert.match(repair, /Do NOT run builds, tests, linters/);
  assert.doesNotMatch(repair, /Review only these tasks\./);
});

test("Ralph finishes ready ordinary tasks across components before switching to high-risk", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const ids = ["a", "hr", "b", "c"];
  const write = (file: string) => () => {
    writeFileSync(join(worktree, file), "hello\n");
    return { status: "complete", work: file, remaining: [] };
  };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md" }, {
    "planner-1-optimize": { updates: [] },
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: ids.map(id => ({ kind: "add", reason: "Greeting", task: { ...task, id,
          gates: [{ id: "file", command: `test -f ${id}` }] } })),
        acceptance: ids.map(id => ({ id, command: `test -f ${id}` })),
        guide: null, reason: "Greeting",
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ids }],
        visual: [], assignments: [
          { id: "a", ...messageResources, component: "web", highRisk: false },
          { id: "hr", ...messageResources, component: "auth", highRisk: true },
          { id: "b", ...messageResources, component: "web", highRisk: false },
          { id: "c", ...messageResources, component: "tui", highRisk: false },
        ],
      }));
      return { summary: "ready" };
    },
    "task-1-worker-1": write("a"),
    "task-2-worker-1": write("b"),
    "task-3-worker-1": write("c"),
    "batch-3-1-member-1": { blocked: false, summary: "OK", findings: [], followUps: [] },
    "task-4-worker-1": write("hr"),
    ...council("batch-4-1"), "batch-4-1-member-3": { scores, summary: "ok", findings: [] },
    ...council("final-5-1"),
    "final-5-1-member-1": { scores, summary: "ok", findings: [], compliance: {
      verdict: "fulfilled", summary: "ok", obligations: [
        { requirement: "Greeting", source: "Spec", planRefs: [1], status: "fulfilled", evidence: "all files" },
      ],
    } },
  });
  assert.equal((await run.run()).outcome, "complete");
  // Ordinary batch ran a -> b (same component) -> c (cross-component), skipping hr until the batch closed.
  const order = [1, 2, 3, 4].map(n => JSON.parse(run.trace.find(e => e.name === `task-${n}-worker-1`).brief.match(/\[\{"id":"[^"]+".*\}\]/)[0])[0].id);
  assert.deepEqual(order, ["a", "b", "c", "hr"]);
  assert.deepEqual(run.trace.filter(e => /^batch-\d+-1-member-1$/.test(e.name)).map(e => e.name),
    ["batch-3-1-member-1", "batch-4-1-member-1"]);
  assert.match(run.journal.get("batch-3-1-prepare"), /b\/a[\s\S]*b\/b[\s\S]*b\/c/);
  assert.doesNotMatch(run.journal.get("batch-3-1-prepare"), /b\/hr/);
});

test("Ralph requires live visual evidence, repairs a failed screen and rejects drift across replay", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting visible in a 10-column terminal");
  const write = (text: string) => () => {
    writeFileSync(join(worktree, "message"), "hello\n" + text);
    return { status: "complete", work: text, remaining: [] };
  };
  const inspect = (status: string) => ({ brief }) => {
    const folder = JSON.parse(brief.match(/buffers in (".*")\./)[1]);
    writeFileSync(join(folder, "screen.txt"), status === "fail" ? "          " + ">" : "hello");
    return { head: git("rev-parse", "greeting"), checks: [{
      id: "details", status: status === "fail" ? "blocked" : "pass", observation: "Details", artifacts: ["screen.txt"],
    }, {
      id: "home", status, requirement: "Greeting visible in 10 columns", followUps: ["Unrelated icon"], observation: status === "fail" ? "Greeting clipped" : "Greeting in first row",
      artifacts: ["screen.txt"],
    }] };
  };
  const verified = { verdict: "fulfilled", summary: "ok", obligations: [
    { requirement: "Greeting", planRefs: [1], source: "Spec", status: "fulfilled", evidence: "first row" },
  ] };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md", review: false }, {
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: [{ kind: "add", reason: "Greeting", task }],
        acceptance: task.gates, guide: null, reason: "Greeting",
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: [task.id] }],
        assignments: [{ id: task.id, ...messageResources, component: "cli", highRisk: false }],
        visual: [
          { id: "details", surface: "tui", scenario: "Details", references: ["missing.txt"], tasks: [task.id] },
          { id: "home", surface: "tui", scenario: "10 columns", tasks: [task.id] },
        ],
      }));
      return { summary: "ready" };
    },
    "planner-1-retry": ({ brief }) => {
      assert.match(brief, /details: missing or empty reference missing.txt/);
      const path = join(worktree, ".ralph/hello.plan.json");
      const plan = JSON.parse(readFileSync(path, "utf8"));
      plan.visual[0].references = [];
      writeFileSync(path, JSON.stringify(plan));
      return { summary: "Use fresh captures" };
    },
    "task-1-worker-1": write("long"),
    "final-1-1-visual": { head: "stale", checks: [] },
    "final-1-1-visual-blocked": { choice: "retry" },
    "final-1-2-visual": { outcome: "failed", reason: "503 temporarily unavailable" },
    "final-1-2-visual-retry": inspect("fail"),
    "final-1-2-repair-worker-1": write("short"),
    "final-1-3-visual": inspect("pass"),
    "final-1-3-compliance": { verdict: "blocked", summary: "missing verification", obligations: [] },
    "final-1-3-incomplete": { choice: "retry" },
    "final-1-4-compliance": verified,
    "final-1-4-incomplete": { choice: "retry" },
    "final-1-5-visual": inspect("pass"),
    "final-1-5-compliance": verified,
  });
  await run.run({ after: "final-1-4-compliance" });
  assert.equal(run.journal.has("final-1-2-acceptance"), false);
  assert.match(run.trace.find(e => e.name === "final-1-2-repair-worker-1").brief, /Greeting clipped/);
  assert.match(run.trace.find(e => e.name === "final-1-3-compliance").brief, /Greeting in first row/);
  writeFileSync(join(run.journal.get("final-1-3-captures"), "screen.txt"), "changed");
  const result = await run.run();
  assert.match(run.journal.get("final-1-4-verify-captures"), /Changed capture/);
  assert.equal(result.final.followUps.length, 1);
  assert.match(result.final.followUps.join("\n"), /Unrelated icon/);
  assert.equal(result.final.visual.head, git("rev-parse", "greeting"));
  assert.equal(result.final.visual.checks[0].artifacts[0].sha256, B.digest("hello"));
});

for (const scenario of ["exhausted", "replan", "rejected", "stale", "unavailable", "product", "empty evidence", "cancelled"]) {
  test("origin thread handling of worker blocks: " + scenario, async t => {
    const { repo, root, git } = checkout(t);
    const worktree = join(root, "linked");
    git("worktree", "add", "-q", "-b", "greeting", worktree);
    writeFileSync(join(repo, "hello.md"), "Greeting");
    const plan = ({ name, brief }) => {
      if (name === "planner-2") assert.match(brief, /isolate Mesa without changing limits/);
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: name === "planner-1" ? [{ kind: "add", reason: "Greeting", task }] : [],
        records: ["**/report.md"], visual: [], acceptance: task.gates, guide: null, reason: "Greeting",
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: [task.id] }],
        assignments: [{ id: task.id, ...messageResources, component: "cli", highRisk: false }],
      }));
      return { summary: "ready" };
    };
    const block = { status: "blocked", work: "Mesa timed out", remaining: ["Planner says stop for approval"], technicalBlock: false };
    const proposal = { incident: "task-1-blocked@" + git("rev-parse", "HEAD"),
      decision: scenario === "product" ? "human" : "replan", evidence: "9 timeouts", reason: "isolate Mesa without changing limits" };
    if (scenario === "product") {
      block.remaining = ["Choose which guarantee to remove"];
      proposal.reason = "Scope decision required";
    }
    if (scenario === "replan") block.work += " during cancel_order. Callers may still be using old signatures.";
    if (scenario === "cancelled") block.work += " (agent may still be running)";
    if (scenario === "stale") proposal.incident = "previous";
    if (scenario === "empty evidence") proposal.evidence = " ";
    const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md", thread: "origin", maxAttempts: 1 }, {
      "progress-plan": "ok", "planner-1": plan, "task-1-worker-1": () => {
        if (scenario === "replan" || scenario === "exhausted") writeFileSync(join(worktree, "report.md"), "9 timeouts");
        if (scenario === "exhausted") return { status: "complete", work: "report", remaining: [] };
        return block;
      },
      "task-1-blocked-supervisor": scenario === "unavailable" ? { outcome: "failed", reason: "closed" } : proposal,
      "task-1-blocked-notice": "ok", "task-1-blocked": { choice: "stop" },
      "planner-2": scenario === "rejected" ? { outcome: "failed", reason: "offline" } : plan,
      "planner-2-retry": { outcome: "failed", reason: "offline" },
      "planner-2-recovery-supervisor": { ...proposal, decision: "retry", incident: "planner-2-recovery@" + git("rev-parse", "HEAD") },
      "planner-3": plan, "task-2-worker-1": block, "task-2-blocked-notice": "ok",
      "task-2-blocked": { choice: "stop" }, "progress-end": "ok",
    });
    if (scenario === "rejected") {
      await run.run({ after: "planner-3" });
      assert.match(run.trace.at(-1).brief, /isolate Mesa without changing limits/);
      return;
    }

    if (scenario === "replan" || scenario === "exhausted") {
      await run.run({ after: scenario === "exhausted" ? "task-1-discard" : "task-1-blocked-supervisor" });
      const { archive } = run.journal.get("task-1-discard");
      if (scenario === "replan") assert.ok(run.trace.at(-1).brief.includes(archive));
      assert.equal(readFileSync(join(archive, "files/report.md"), "utf8"), "9 timeouts");
      assert.throws(() => readFileSync(join(worktree, "report.md")), { code: "ENOENT" });
      if (scenario === "exhausted") return;
    }
    assert.match((await run.run()).stopped, /Mesa timed out/);
    if (scenario === "cancelled") {
      assert.ok(!run.journal.has("task-1-discard"));
      return;
    }
    assert.deepEqual(run.trace.filter(e => e.kind === "ask").map(e => e.name),
      [scenario === "replan" ? "task-2-blocked" : "task-1-blocked"]);
    if (scenario === "product") assert.match(run.trace.find(e => e.kind === "ask").data.reason, /Scope decision required/);
    assert.equal(run.journal.has("task-1-blocked-supervisor"), true);
    assert.deepEqual(JSON.parse(readFileSync(join(worktree, ".ralph/hello.backlog.json"), "utf8")).human, []);
  });
}

test("a hold during acceptance backoff precedes remeasurement and downstream validation", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const next = "final-1-1-acceptance-quiet-1";
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md", review: false, thread: "origin" }, {
    "progress-plan": "ok",
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: [{ kind: "add", reason: "Greeting", task }],
        acceptance: [...task.gates, { id: "timing", command: "true", resources: ["idle-host"] },
          { id: "validate", command: "false" }],
        guide: null, reason: "Greeting", visual: [],
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ["hello"] }],
        assignments: [{ id: "hello", ...messageResources, component: "cli", highRisk: false }],
      }));
      return { summary: "ready" };
    },
    "task-1-worker-1": () => {
      writeFileSync(join(worktree, "message"), "hello");
      return { status: "complete", work: "done", remaining: [] };
    },
    [`comm-${next}-1-notice`]: "ok",
    [`comm-${next}-1-hold`]: { choice: "resume" },
  });
  run.journal.set("final-1-1-acceptance", { passed: false, mutated: false, gates: [
    { id: "text", status: "pass" }, { id: "timing", status: "error", quiet: { retryable: true } }, { id: "validate", status: "pass" },
  ] });
  await run.run({ after: next + "-backoff" });
  appendFileSync(join(worktree, ".ralph/comm.jsonl"), JSON.stringify({
    run: run.journal.get("setup").commId, id: "pause", action: "hold", message: "Inspect",
  }) + "\n");
  await run.run({ after: `comm-${next}-1-hold` });
  assert.ok(!run.journal.has(next));
  await run.run({ after: next });
  assert.equal(run.journal.get(next).passed, false);
  assert.deepEqual(run.journal.get(next).gates.map(g => g.id), ["timing", "validate"]);
});

test("an approved repair cannot ship when a deferred acceptance gate fails", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const plan = (id: string) => () => {
    writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
      changes: [{ kind: "add", reason: "Greeting", task: { ...task, id } }],
      acceptance: [...task.gates, { id: "other", command: "test ! -e regression" }],
      guide: null, reason: "Greeting", deferUntilApproval: ["other"],
      visual: [
        { id: "home", surface: "tui", scenario: "Greeting", tasks: ["hello"] },
        { id: "details", surface: "tui", scenario: "Details", tasks: [id] },
      ],
      obligations: [{ requirement: "Greeting", source: "Spec", tasks: [id] }],
      assignments: [{ id, ...messageResources, component: "cli", highRisk: false }],
    }));
    return { summary: "ready" };
  };
  const write = (file: string) => () => {
    writeFileSync(join(worktree, file), "hello\n");
    return { status: "complete", work: file, remaining: [] };
  };
  const screen = (...ids: string[]) => ({ brief }) => {
    const folder = JSON.parse(brief.match(/buffers in (".*")\./)[1]);
    writeFileSync(join(folder, "screen.txt"), "hello");
    return { head: git("rev-parse", "greeting"), checks: ids.map(id =>
      ({ id, status: "pass", observation: "Visible", artifacts: ["screen.txt"] })) };
  };
  const row = { requirement: "Greeting", source: "Spec", planRefs: [1] };
  const run = harness(await loadWorkflow("../ralph.ts"), {
    repo, worktree, spec: "hello.md", review: false, maxCycles: 2, thread: "origin",
  }, {
    "gaps-1-notice": "ok", "gaps-2-notice": "ok", "progress-end": "ok",
    "progress-plan": "ok",
    "planner-1": plan("hello"), "task-1-worker-1": write("message"),
    "final-1-1-visual": screen("home", "details"),
    "final-1-1-compliance": { verdict: "gaps", summary: "missing", obligations: [
      { ...row, status: "fulfilled", evidence: "message" },
      { ...row, status: "gap", evidence: "missing help" },
    ] },
    "planner-2": plan("help"), "task-2-worker-1": write("regression"),
    "final-2-1-visual": () => ({ head: git("rev-parse", "greeting"), checks: ["home", "details"].map(id =>
      ({ id, status: "blocked", observation: "x".repeat(400) + "Terminal unavailable", artifacts: [] })) }),
    "final-2-1-visual-blocked-supervisor": ({ thread }) => {
      assert.equal(thread.threadId, "origin");
      return { incident: "final-2-1-visual-blocked@" + git("rev-parse", "greeting"),
        decision: "retry", reason: "Transient failure", evidence: "Terminal is available again" };
    },
    "final-2-2-visual": () => ({ head: git("rev-parse", "greeting"), checks: [
      { id: "home", status: "unchanged", observation: "Same greeting", artifacts: [] },
      { id: "details", status: "unchanged", observation: "Same details", artifacts: [] },
    ] }),
    "final-2-2-visual-blocked-supervisor": () => ({
      incident: "final-2-2-visual-blocked@" + git("rev-parse", "greeting"),
      decision: "retry", reason: "Fresh capture available", evidence: "Terminal now renders details",
    }),
    "final-2-3-visual": { outcome: "failed", reason: "Terminal disconnected" },
    "final-2-3-visual-blocked-notice": "ok", "final-2-3-visual-blocked": { choice: "retry" },
    "final-2-4-visual": screen("details"),
    "final-2-4-compliance": { verdict: "fulfilled", summary: "ok", obligations: [
      { ...row, status: "fulfilled", evidence: "message" },
      { ...row, status: "fulfilled", evidence: "help" },
    ] },
  });
  assert.equal((await run.run()).outcome, "partial");
  const dashboard = run.trace.find(e => e.name === "progress-end").brief;
  assert.match(dashboard, /"gapTrend":\[1,1\]/);
  assert.match(dashboard, /Terminal now renders details/);
  assert.ok(run.journal.has("final-2-2-visual-blocked-supervisor"));
  const notice = run.trace.find(e => e.name === "final-2-1-visual-blocked-supervisor");
  assert.ok(notice.brief.includes(JSON.stringify(run.journal.get("final-2-1-evidence").blocked)));
  assert.match(run.journal.get("final-2-2-evidence").blocked, /Fresh capture required/);
  assert.deepEqual(run.trace.filter(e => e.kind === "ask").map(e => e.name), ["final-2-3-visual-blocked"]);
  const reused = run.journal.get("final-2-4-evidence").evidence.checks.find(c => c.id === "home");
  assert.equal(reused.capturedAt, run.journal.get("final-1-1-evidence").evidence.head);
  assert.equal(reused.reuseReason, "Same greeting");
  assert.equal(run.journal.get("final-2-4-delivery").passed, false);
  assert.match(readFileSync(B.fileOf(worktree, "hello"), "utf8"), /Acceptance other: fail/);

  // Replay a pre-change run where the retry passed but a capture changed before delivery.
  delete run.journal.get("setup").supervisorActions;
  run.journal.set("final-2-2-evidence", run.journal.get("final-2-4-evidence"));
  run.journal.set("final-2-2-compliance", run.journal.get("final-2-4-compliance"));
  run.journal.set("final-2-2-delivery", { passed: true, gates: [], mutated: false });
  run.journal.set("final-2-2-verify-captures", "Capture changed");
  const before = "final-2-2-incomplete-notice";
  assert.deepEqual(await run.run({ before }), { paused: { before } });
});

test("three consecutive closures failing the same scene require a decision before replanning", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting visible");
  const script: Parameters<typeof harness>[2] = {};
  for (const cycle of [1, 2, 3]) {
    const id = "hello-" + cycle;
    script[`planner-${cycle}`] = () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: [{ kind: "add", reason: "Greeting", task: { ...task, id } }],
        acceptance: task.gates, guide: null, reason: "Greeting",
        visual: [{ id: "home", surface: "tui", scenario: "Greeting", tasks: [id] }],
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: [id] }],
        assignments: [{ id, ...messageResources, component: "cli", highRisk: false }],
      }));
      return { summary: "ready" };
    };
    script[`task-${cycle}-worker-1`] = () => {
      writeFileSync(join(worktree, "message"), "hello\n" + cycle);
      return { status: "complete", work: id, remaining: [] };
    };
    script[`final-${cycle}-1-visual`] = ({ brief }) => {
      assert.match(brief, /Ignore icon size/);
      const folder = JSON.parse(brief.match(/buffers in (".*")\./)[1]);
      writeFileSync(join(folder, "screen.txt"), "clipped");
      return { head: git("rev-parse", "greeting"), checks: [{
        id: "home", status: "fail", requirement: "Greeting visible", observation: id, followUps: ["Icon " + cycle], artifacts: ["screen.txt"],
      }] };
    };
  }
  Object.assign(script, {
    "progress-plan": "ok", "gaps-1-notice": "ok", "gaps-2-notice": "ok", "progress-end": "ok",
    "final-3-1-visual-stalled-supervisor": { outcome: "failed", reason: "unavailable" },
    "final-3-1-visual-stalled-notice": "ok", "final-3-1-visual-stalled": { choice: "stop" },
  });
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md", thread: "origin", notes: ["Ignore icon size"], maxRepairs: 0 }, script);
  await run.run({ after: "final-2-1-evidence" });
  assert.match((await run.run()).stopped, /home.*\n.*hello-3/);
  assert.match(run.trace.find(e => e.name === "progress-end").brief, /"gapTrend":\[1,1,1\]/);
  assert.match(JSON.parse(readFileSync(B.fileOf(worktree, "hello"), "utf8")).followUps.at(-1), /Icon 3/);
  assert.equal(run.trace.filter(e => e.kind === "ask").length, 1);
});

test("supervisor priority, hold and late findings survive replay without repeating commands", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const file = join(worktree, ".ralph", "comm.jsonl");
  const line = (message: object) => JSON.stringify({ run: run.journal.get("setup").commId, ...message }) + "\n";
  const tasks = ["a", "b"].map(id => ({ ...task, id, gates: [{ id, command: "test -f " + id }] }));
  const audit = { verdict: "fulfilled", summary: "ok", obligations: [
    { requirement: "Greeting", planRefs: [1], source: "Spec", status: "fulfilled", evidence: "files" },
  ] };
  const plan = (data: object) => {
    writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify(data));
    return { summary: "ready" };
  };
  const write = (id: string) => ({ brief }) => {
    assert.ok(brief.includes(`"id":"${id}"`));
    writeFileSync(join(worktree, id), id);
    return { status: "complete", work: id, remaining: [] };
  };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md", thread: "origin", review: false }, {
    "planner-1": () => plan({
      changes: tasks.map(task => ({ kind: "add", reason: "Greeting", task })),
      acceptance: tasks.flatMap(t => t.gates), guide: null, reason: "Greeting",
      obligations: [{ requirement: "Greeting", source: "Spec", tasks: ["a", "b"] }],
      visual: [], assignments: tasks.map(t => ({ id: t.id, ...messageResources, component: "cli", highRisk: false })),
    }),
    "progress-plan": "ok",

    "planner-1-optimize": ({ brief }) => {
      assert.match(brief, /message ↔ message/);
      return { updates: [] };
    },
    "task-1-worker-1": call => {
      appendFileSync(file, line({ id: "wait", action: "hold", message: "inspect" }).repeat(2));
      return write("b")(call);
    },
    "comm-task-1-gates-1-1-notice": "ok", "comm-task-1-gates-1-1-hold": { choice: "resume" },
    "task-2-worker-1": write("a"),
    "final-2-1-compliance": () => {
      appendFileSync(file, line({ id: "late", action: "finding", message: "Check greeting again" }).repeat(2));
      return audit;
    },
    "planner-3": ({ brief }) => {
      assert.equal(brief.split("Check greeting again").length, 2);
      return plan({ delta: true, changes: [], reason: "verified" });
    },
    "final-3-1-compliance": audit, "progress-end": "ok",
    "comm-final-3-1-close-2-verified-supervisor": { outcome: "failed", reason: "unavailable" },
    "comm-final-3-1-close-2-verified-notice": { outcome: "failed", reason: "unavailable" },
    "comm-final-3-1-close-2-verified-decision": { choice: "retry" },
    "comm-final-3-1-close-1-notice": "ok", "comm-final-3-1-close-1-hold": () => {
      writeFileSync(join(repo, "hello.md"), "Changed spec");
      return { choice: "resume" };
    },
  });
  await run.run({ after: "planned-1" });
  writeFileSync(file, "bad json\n" + line({ id: "stale", run: "old", action: "hold", message: "ignore" })
    + line({ id: "order", action: "prioritize", task: "b" }));
  await run.run({ after: "comm-task-1-gates-1-1-hold" });
  assert.ok(!run.journal.has("task-1-gates-1"));
  await run.run({ after: "comm-final-2-1-reviewed-1" });
  await run.run({ before: "comm-final-3-1-close-1" });
  appendFileSync(file, line({ id: "close", action: "hold", message: "Check spec" }));
  await run.run({ before: "comm-final-3-1-close-2-verified-decision" });
  assert.match(run.journal.get("comm-final-3-1-close-2-verified").ralphOperationFailure, /Spec changed/);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  assert.equal((await run.run()).outcome, "complete");
  assert.equal(run.trace.filter(e => e.kind === "ask").length, 3);
  assert.ok(run.journal.has("planner-3") && run.journal.has("final-3-1-compliance"));
  assert.throws(() => readFileSync(file), { code: "ENOENT" });
  assert.match(readFileSync(join(worktree, ".ralph", "comm-" + run.journal.get("setup").commId + ".jsonl"), "utf8"), /Check greeting again/);
});

test("worker submodules use pinned local objects and fetch only required missing dependencies", async t => {
  const { root, repo, git } = checkout(t);
  const remote = join(root, "remote");
  const worker = join(root, "worker");
  git("clone", "-q", repo, remote);
  const pin = git("rev-parse", "HEAD");
  writeFileSync(join(repo, ".gitmodules"), '[submodule "dep"]\n path = dep\n url = file://' + remote + '\n');
  git("add", ".gitmodules");
  git("update-index", "--add", "--cacheinfo", "160000," + pin + ",dep");
  git("commit", "-qm", "Pin dependency");
  git("worktree", "add", "-q", "--detach", worker);
  process.env.GIT_ALLOW_PROTOCOL = "file";
  await prepareModules(repo, worker, [], repo);
  assert.throws(() => readFileSync(join(worker, "dep/message")), { code: "ENOENT" });
  await prepareModules(repo, worker, ["dep"], repo);
  assert.equal(git("-C", join(worker, "dep"), "rev-parse", "HEAD"), pin);
  git("worktree", "remove", "--force", worker);

  git("submodule", "update", "-q", "--init");
  const source = join(repo, "dep");
  writeFileSync(join(source, "message"), "newer");
  git("-C", source, "commit", "-qam", "New revision");
  const newer = git("-C", source, "rev-parse", "HEAD");
  rmSync(remote, { recursive: true });
  for (const revision of [newer, pin]) {
    git("-C", source, "checkout", "-q", revision);
    writeFileSync(join(source, "message"), "private edits");
    git("worktree", "add", "-q", "--detach", worker);
    await prepareModules(repo, worker, ["dep"], repo);
    assert.equal(readFileSync(join(worker, "dep/message"), "utf8"), "old\n");
    assert.equal(readFileSync(join(source, "message"), "utf8"), "private edits");
    git("-C", join(worker, "dep"), "checkout", "-q", newer);
    git("-C", worker, "add", "--all");
    assert.deepEqual(await changedLinks(worker, "HEAD", git("-C", worker, "write-tree")), ["dep"]);
    git("worktree", "remove", "--force", worker);
    git("-C", source, "restore", "message");
  }
});

test("a serial task and conflicting edits do not hide a compatible worker later in the queue", async () => {
  await loadWorkflow("../ralph.ts");
  const { waveCandidates } = await import("../lib/waves.ts");
  const edit = (id: string, writes: string[], reads = ["shared"]) =>
    ({ id, component: "app", highRisk: false, parallel: true, reason: "", reads, writes, exclusive: ["db"] });
  const ready = [
    { ...edit("probe", []), parallel: false, reason: "local fixture" },
    edit("api", ["src/api/**"]), edit("client", ["client"], ["src/api/types"]),
    edit("duplicate", ["src/api/routes"]), edit("config", ["shared"]), edit("docs", ["docs"]),
  ];
  assert.deepEqual(waveCandidates(ready, 3).candidates, ["api", "docs"]);
});

test("validation waits for a shared service while an independent check can release it", async t => {
  const { repo: root } = checkout(t);
  const { checkTasks } = await import("../lib/gates.ts");
  const tasks = [
    "while [ ! -f ready ]; do sleep 0.02; done; touch released",
    "test -f released",
    "touch ready",
  ].map((command, i) => ({ ...task, id: String(i), gates: [{ id: "once", command: "mkdir only-once", reusable: true, resources: [] }, { id: "check", command, timeoutMs: 5000 }] }));
  const reports = await checkTasks(root, tasks, true, tasks.map(({ id }) =>
    ({ id, component: "app", highRisk: false, exclusive: [id === "2" ? "browser" : "service"] })));
  assert.deepEqual(reports.flatMap(r => r.gates.map(g => g.status)), Array(6).fill("pass"));
});

test("a task rechecks the same condition after changing state even with a peer", async t => {
  const { root } = checkout(t);
  const { checkTasks } = await import("../lib/gates.ts");
  const gates = ["test ! -f down", "touch down", "test ! -f down"].map((command, i) => ({ id: String(i), command }));
  for (const peers of [[], [{ ...task, id: "peer", gates: [gates[0]] }]]) {
    const [report] = await checkTasks(root, [{ ...task, gates }, ...peers], true);
    assert.deepEqual(report.gates.map(g => g.status), ["pass", "pass", "fail"]);
    rmSync(join(root, "down"));
  }
});

test("v7 integrates three independent edits once, prioritizes the critical path and shares exact gates across replay", async t => {
  // T3 decodes a journaled null probe as an own undefined property on resume.
  const agent = T3.agent.try;
  t.mock.method(T3.agent, "try", (name, options) => effect(async context => {
    const answer = await agent(name, options).run(context);
    if (name === "wave-1-probe-2-1-resume") answer.value.probe = undefined;
    return answer;
  }));
  const { root, repo, git } = checkout(t);
  const module = join(root, "dependency");
  git("clone", "-q", repo, module);
  const oldPin = git("-C", module, "rev-parse", "HEAD");
  writeFileSync(join(module, "message"), "pinned");
  git("-C", module, "commit", "-qam", "Pin dependency");
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", module, "dep");
  git("commit", "-qm", "Add dependency");
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  git("-C", worktree, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
  const pin = git("rev-parse", "HEAD:dep");
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const ids = ["a", "b", "critical", "child"];
  const gate = `test -f a && test -f b && test -f critical && echo checked >> '${root}/count'`;
  const tasks = ids.map(id => ({ ...task, id, dependsOn: id === "child" ? ["critical"] : [],
    gates: [{ id, reusable: true, command: id === "child" ? "test -f child" : gate },
      ...(id === "critical" ? [{ id: "early", reusable: true, inputs: [id], resources: ["service"],
        command: `test -f critical && echo early >> '${root}/early'` }] : [])] }));
  const paths = new Set<string>();
  const edit = (id: string) => async ({ workspace, brief }) => {
    assert.ok(brief.includes(`"id":"${id}"`));
    const cwd = workspace.worktreePath;
    if (id !== "child") {
      assert.ok(cwd.startsWith(join(worktree, ".ralph", "worktrees") + "/"));
      assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" }), "");
      assert.equal(git("-C", join(cwd, "dep"), "rev-parse", "HEAD"), pin);
      assert.equal(readFileSync(join(cwd, "dep/message"), "utf8"), "pinned");
      assert.ok(git("-C", join(cwd, "dep"), "rev-parse", "--absolute-git-dir").startsWith(cwd + "/"));
      paths.add(cwd);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(paths.size, 3);
    }
    writeFileSync(join(cwd, id), id);
    if (id === "critical") {
      execFileSync("git", ["add", id], { cwd });
      execFileSync("git", ["commit", "-qm", "private"], { cwd });
    }
    return { status: "complete", work: id, remaining: [] };
  };
  const definition = await loadWorkflow("../ralph.ts");
  assert.equal(definition.version, 7);
  const run = harness(definition, { repo, worktree, spec: "hello.md", review: false, thread: "origin" }, {
    "progress-plan": "ok", "task-1-recovered": "ok", "progress-end": "ok", "batch-4-1-notice": "ok",
    "task-1-drift-1-supervisor": { outcome: "failed", reason: "offline" },
    "task-1-drift-1-notice": "ok", "task-1-drift-1": () => {
      assert.equal(readFileSync(join(worktree, "unexpected"), "utf8"), "preserve");
      assert.equal(git("-C", worktree, "rev-parse", ":dep"), oldPin);
      rmSync(join(worktree, "unexpected"));
      return { choice: "retry" };
    },
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: tasks.map(task => ({ kind: "add", reason: "Greeting", task })),
        acceptance: [{ id: "all", command: "test -f a && test -f b && test -f critical && test -f child" }],
        guide: null, reason: "Greeting", visual: [],
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ids }],
        assignments: ids.map(id => ({ id, component: "shared", highRisk: false, reads: ["app/[id]/page.tsx"], writes: [id], exclusive: ["service"] })),
      }));
      return { summary: "ready" };
    },
    "wave-1-worker-1": edit("critical"),
    "wave-1-worker-2": async call => ({ ...await edit("a")(call), status: "continue",
      probe: { resources: ["service"], command: "test -f a" } }),
    "wave-1-probe-1-1-resume": ({ brief }) => {
      assert.match(brief, /"code":0/);
      return { status: "continue", work: "a", remaining: [], probe: { resources: ["service"], command: "test -f a" } };
    },
    "wave-1-probe-2-1-resume": ({ brief }) => {
      assert.match(brief, /"code":0/);
      return { status: "complete", work: "a", remaining: [] };
    },
    "wave-1-worker-3": async call => {
      const answer = await edit("b")(call);
      for (let i = 0; i < 500 && !run.journal.has("wave-1-worker-2-stage"); i++)
        await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(run.journal.get("wave-1-worker-2-stage")?.outcome, "done");
      assert.equal(git("-C", worktree, "status", "--porcelain"), "");
      return answer;
    },
    "task-4-worker-1": edit("child"),
    "final-4-1-compliance": { verdict: "fulfilled", summary: "ok", obligations: [
      { requirement: "Greeting", planRefs: [1], source: "Spec", status: "fulfilled", evidence: "files" },
    ] },
  }, true);
  run.journal.set("wave-1-capacity", 3);
  await run.run({ after: "wave-1-worker-1-checkout" });
  await run.run({ after: "task-1-integrate" });
  // Replay an old wave that staged a foreign gitlink, with unrelated drift on the first check.
  git("-C", worktree, "update-index", "--cacheinfo", "160000," + oldPin + ",dep");
  run.journal.get("wave-1-combine").tree = git("-C", worktree, "write-tree");
  writeFileSync(join(worktree, "unexpected"), "preserve");
  await run.run({ after: "task-1-drift-1-gates-1" });
  assert.equal((await run.run()).outcome, "complete");
  assert.equal(git("-C", worktree, "rev-parse", "HEAD:dep"), pin);
  assert.ok(run.journal.has("task-1-recovered") && run.journal.has("task-1-drift-1-notice"));
  assert.equal(readFileSync(join(root, "early"), "utf8"), "early\n");
  assert.ok(run.journal.get("wave-1-combine").early.some(e => e.task === "critical"));
  assert.equal(readFileSync(join(root, "count"), "utf8"), "checked\n");
  assert.equal(git("rev-list", "--count", "main..greeting"), "2");
  const privateTrees = join(worktree, ".ralph", "worktrees");
  assert.equal(git("worktree", "list", "--porcelain").includes(privateTrees), false);
  assert.throws(() => readFileSync(privateTrees), { code: "ENOENT" });
  assert.equal(measure({ version: 7, runId: "wave", entries: run.trace }).batches!.committedTasks, 4);
});

for (const scenario of ["stage replay", "priority", "conflict", "fallback hold", "deferred replan", "supervisor replan", "dirty module", "module mutation", "gate mutation", "host noise", "failed gate", "ahead", "repaired", "collision", "local decision", "gate removal", "unsafe", "unsafe complete", "unsafe repair", "unsafe handoff"]) {
  test("v7 isolates work and preserves the verification boundary: " + scenario, async t => {
    const { root, repo, git } = checkout(t);
    const worktree = join(root, "linked");
    if (scenario === "dirty module" || scenario === "module mutation") {
      git("-c", "protocol.file.allow=always", "submodule", "add", "-q", repo, "dep");
      git("commit", "-qm", "Add dependency");
    }
    git("worktree", "add", "-q", "-b", "greeting", worktree);
    writeFileSync(join(repo, "hello.md"), "Greeting");
    if (scenario === "module mutation" || scenario === "dirty module") {
      git("-C", worktree, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
      git("config", "submodule.dep.ignore", scenario === "module mutation" ? "all" : "dirty");
      writeFileSync(join(worktree, "dep/build.log"), "generated");
    }
    const unsafeRepair = scenario === "unsafe repair" || scenario === "unsafe handoff";
    const local = scenario === "deferred replan" || scenario === "local decision" || scenario === "gate removal";
    const overlap = ["priority", "ahead", "repaired", "collision"].includes(scenario);
    const ids = scenario === "priority" ? ["first", "second", "third"] : ["first", "second"];
    const tasks = ids.map(id => ({ ...task, id, dependsOn: overlap && id !== "first" ? ["first"] : [],
      gates: [...(scenario === "host noise" && id === "first" ?
        [{ id: "cached", command: "test -f first", resources: [], reusable: true }] : []),
        { id, command: scenario === "module mutation" ? "test -f second && echo changed > dep/message"
        : scenario === "gate mutation" ? "test -f second || echo changed > message" : "test -f " + id }] }));
    const write = (file: string, content = file) => ({ workspace }) => {
      if (scenario === "fallback hold") return { status: "gaps", work: "needs serial run", remaining: ["shared fixture"] };
      writeFileSync(join(workspace?.worktreePath ?? worktree, file), content);
      return { status: "complete", work: file, remaining: [] };
    };
    const plan = (data: object) => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify(data));
      return { summary: "planned" };
    };
    const clean = { blocked: false, summary: "ok", findings: [], followUps: [] };
    const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md", review: overlap,
      ...(scenario === "host noise" || scenario === "priority" || local || unsafeRepair || scenario === "fallback hold" || scenario === "supervisor replan" ? { thread: "origin" } : {}) }, {
      "planner-1": () => plan({
        changes: tasks.map(task => ({ kind: "add", reason: "Greeting", task })),
        acceptance: task.gates, guide: null, reason: "Greeting", visual: [],
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ids }],
        assignments: ids.map(id => ({ id, component: id, highRisk: false, reads: [], writes: id === "second" ? [id, "wrong"] : scenario === "ahead" ? [id, "wrong"] : [id],
          ...(scenario === "priority" && id === "second" ? { serialReason: "local fixture" } : {}), exclusive: scenario === "host noise" && id === "first" ? ["idle-host"] : ["fixture"] })),
      }),
      "wave-1-worker-1": scenario === "unsafe complete" ? {
        status: "complete", work: "edits ready", remaining: [], handoff: "background process still running",
      } : local || scenario === "unsafe" ? { status: "blocked",
        work: local ? "cancel_order callers may still be using old signatures" : "process still running", remaining: ["choose"] } : write("first"),
      "wave-1-idle-0": { choice: "stop" },
      "task-1-drift-1": { choice: "stop" },
      "task-1-gates-2-recovery-5-supervisor": { decision: "wait", recheckSeconds: 60,
        incident: "task-1-gates-2-recovery-5:operation", reason: "monitor restarting", evidence: "service starting" },
      "task-1-gates-2-recovery-5-recheck-1-supervisor": { decision: "retry",
        incident: "task-1-gates-2-recovery-5:operation", reason: "ready", evidence: "counters available" },
      "wave-1-worker-2": scenario === "dirty module" ? call => {
        writeFileSync(join(call.workspace.worktreePath, "dep/message"), "local edits");
        return write("second", "partial")(call);
      } : write(scenario === "conflict" ? "undeclared" : local ? "second" : "wrong"),
      "task-1-worker-1": write("first", "a\n".repeat(1000)),
      "task-1-worker-2": call => {
        if (scenario === "unsafe handoff") return {
          status: "blocked", work: "repair incomplete", remaining: [], handoff: "process still running",
        };
        if (scenario === "unsafe repair") return { outcome: "failed", reason: "agent could not be stopped" };
        assert.equal(readFileSync(join(worktree, "first"), "utf8"), "first");
        assert.match(call.brief, /test -f second/);
        if (scenario === "gate mutation") {
          assert.match(call.brief, /gates changed files/);
          assert.equal(readFileSync(join(worktree, "message"), "utf8"), "changed\n");
          git("-C", worktree, "restore", "message");
        }
        rmSync(join(worktree, "wrong"));
        return write("second")(call);
      },
      "task-2-worker-1": write("second"),
      "batch-1-1-member-1": scenario !== "ahead" && scenario !== "priority" ? { ...clean, findings: [
        { severity: "major", requirement: "Greeting", issue: "typo", evidence: "first:1", fix: "edit" },
      ] } : clean,
      "batch-1-1-ahead-worker-1": write("second", "preview"),
      "batch-1-1-repair-worker-1": call => {
        if (scenario === "collision") writeFileSync(join(worktree, "second"), "repaired");
        return write("first", "fixed")(call);
      },
      "batch-1-2-member-1": clean,
      "progress-end": "ok", "progress-plan": "ok", "batch-1-1-notice": "ok",
      "task-wave-1-0-blocked-supervisor": { incident: "task-wave-1-0-blocked@" + git("rev-parse", "HEAD"),
        decision: scenario === "gate removal" ? "replan" : "human", independent: true, evidence: "local to first", reason: "choose" },
      "task-wave-1-0-blocked-notice": "ok", "task-wave-1-0-blocked": { choice: "replan", reason: "use first" },
      "planner-2": () => plan({ delta: true, changes: [], reason: "use first",
        ...(scenario === "gate removal" ? { acceptance: [{ id: "other", command: "true" }] }
          : { obligations: [{ requirement: "Different", source: "Spec", tasks: ["first"] }] }) }),
      "planner-2-retry": ({ brief }) => {
        assert.match(brief, scenario === "gate removal" ? /dropped acceptance gate/ : /Delta dropped an obligation/);
        return plan({ delta: true, changes: [], reason: "use first" });
      },
    }, true);
    run.journal.set("wave-1-capacity", 2);
    run.journal.set("batch-1-1-ahead-capacity", 2);
    if (scenario === "stage replay") {
      await run.run({ before: "wave-1-combine" });
      // Lose only the last stage record after Git applied both patches.
      const first = run.journal.get("wave-1-worker-1-stage").value;
      const second = run.journal.get("wave-1-worker-2-stage").value;
      run.journal.delete(first.before === second.tree ? "wave-1-worker-1-stage" : "wave-1-worker-2-stage");
      await run.run({ after: "wave-1-combine" });
      assert.deepEqual(run.journal.get("wave-1-combine").ids, ids);
      return;
    }
    if (scenario === "priority") {
      await run.run({ after: "task-1-commit" });
      const command = { run: run.journal.get("setup").commId, id: "order", action: "prioritize", task: "second" };
      appendFileSync(join(worktree, ".ralph/comm.jsonl"), JSON.stringify(command) + "\n");
      // With one slot the prioritized owner keeps it through verification.
      run.journal.set("task-2-ahead-capacity", 1);
      await run.run({ after: "task-2-commit" });
      assert.ok(run.journal.has("task-2-worker-1") && !run.journal.has("batch-1-1-ahead-worker-1"));
      assert.ok(!run.journal.has("task-2-ahead-worker-1"));
      return;
    }

    if (scenario === "fallback hold" || scenario === "deferred replan") {
      await run.run({ after: "wave-1-combine" });
      const hold = scenario === "fallback hold";
      const command = { run: run.journal.get("setup").commId, id: "now", action: hold ? "hold" : "replan", message: "Review" };
      appendFileSync(join(worktree, ".ralph/comm.jsonl"), JSON.stringify(command) + "\n");
      const expected = hold ? "comm-integrate-1-1-notice" : "task-wave-1-0-blocked-notice";
      assert.deepEqual(await run.run({ before: expected }), { paused: { before: expected } });
      assert.ok(!run.journal.has("task-1-worker-1") && !run.journal.has("planner-2"));
      return;
    }
    if (scenario === "host noise") {
      const os = (await import("node:os")).default;
      const { syncBuiltinESMExports } = await import("node:module");
      let busy = false;
      const mock = t.mock.method(os, "cpus", () => busy ? [] : [{ times: { user: 0, sys: 0, nice: 0, irq: 0 } }]);
      syncBuiltinESMExports();
      try {
        await run.run({ before: "task-1-gates-2" });
        busy = true;
        await run.run({ after: "task-1-gates-2-recovery-5-recheck-0" });
        assert.match(run.journal.get("task-1-gates-2").ralphOperationFailure, /Host not quiet/);
        assert.equal(readFileSync(join(worktree, "second"), "utf8"), "second");
        busy = false;
        await run.run({ after: "task-1-commit" });
        assert.ok(run.journal.has("task-1-commit"));
        assert.equal(run.journal.get("task-1-gates-2-recovery-6").reports[0].gates[0].reused, true);
        assert.equal(run.trace.filter(e => e.kind === "ask").length, 0);
        assert.ok(!run.journal.has("task-1-discard") && !run.journal.has("task-1-worker-3"));
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      return;
    }
    if (scenario === "supervisor replan") {
      await run.run({ after: "wave-1-combine" });
      const file = join(worktree, ".ralph/comm.jsonl");
      const command = { run: run.journal.get("setup").commId, id: "scope", action: "replan", message: "Recheck fixtures" };
      appendFileSync(file, JSON.stringify(command) + "\n");
      await run.run({ after: "planner-2" });
      assert.match(run.trace.find(e => e.name === "planner-2").brief, /Recheck fixtures/);
      assert.ok(run.journal.has("wave-1-combine") && !run.journal.has("task-1-integrate"));
      assert.equal(git("-C", worktree, "status", "--porcelain"), "");
      return;
    }
    if (scenario === "dirty module") {
      await run.run({ after: "task-1-commit" });
      assert.equal(readFileSync(join(worktree, "dep/build.log"), "utf8"), "generated");
      writeFileSync(join(worktree, "dep/message"), "ignored build output");
    }
    if (scenario === "module mutation") {
      assert.match((await run.run()).stopped, /Submodule changes detected/);
      assert.ok(run.journal.has("task-1-worker-2"));
      assert.equal(readFileSync(join(worktree, "dep/message"), "utf8"), "changed\n");
      assert.ok(!run.journal.has("task-1-discard"));
      return;
    }
    if (unsafeRepair) {
      assert.match((await run.run()).stopped, /could not be stopped|process still running/);
      assert.ok(run.journal.has("progress-end") && !run.journal.has("task-1-discard"));
      assert.equal(readFileSync(join(worktree, "first"), "utf8"), "first");
      return;
    }
    if (scenario === "unsafe" || scenario === "unsafe complete") {
      assert.match((await run.run()).stopped, /process still running/);
      assert.ok(!run.journal.has("wave-1-combine") && !run.journal.has("task-1-commit"));
      return;
    }
    const last = local || scenario === "failed gate" || scenario === "gate mutation" ? 1 : 2;
    await run.run(local ? { after: "planned-2" } : { after: `task-${last}-commit` });
    assert.ok(run.journal.has(`task-${last}-commit`));
    assert.equal(readFileSync(join(worktree, "second"), "utf8"), overlap && scenario !== "collision" ? "preview" : "second");
    if (overlap) assert.ok(run.journal.has("batch-1-1-ahead-worker-1"));
    if (local) {
      assert.ok(run.journal.has("planned-2"));
      const order = [...run.journal.keys()];
      assert.ok(order.indexOf("wave-1-combine") < order.indexOf("task-wave-1-0-blocked-supervisor"));
      if (scenario === "local decision") assert.ok(order.indexOf("task-1-commit") < order.indexOf("task-wave-1-0-blocked"));
      else assert.ok(!run.journal.has("task-wave-1-0-blocked"));
    } else {
      assert.equal(readFileSync(join(worktree, "first"), "utf8"), overlap && scenario !== "ahead" ? "fixed"
        : overlap ? "a\n".repeat(1000) : "first");
      assert.throws(() => readFileSync(join(worktree, "wrong")), { code: "ENOENT" });
    }
  });
}

test("v7 resumes a valid plan, delegates, integrates evidence and reuses slots until completion", async t => {
  const { repo, git, root } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  appendFileSync(join(repo, ".git/info/exclude"), "\nproof.txt\nwarm\n");
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const definition = await loadWorkflow("../ralph.ts");
  assert.equal(definition.version, 7);
  const input = { repo, worktree, spec: "hello.md", review: false };
  const ids = ["a", "b", "c", "d"];
  const first = harness(definition, input, {
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: ids.map((id, i) => ({ kind: "add", reason: "Greeting", task: { ...task, id,
          dependsOn: i < 2 ? [] : ["a", "b"], gates: [{ id, command: "test -f " + (id === "a" ? "src/a" : id) }] } })),
        records: ["proof.txt"], acceptance: [{ id: "all", command: "grep -qx ok proof.txt && cat src/a b c d" }],
        guide: null, reason: "Greeting", visual: [],
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ids }],
        assignments: ids.map(id => ({ id, component: "app", highRisk: false, reads: [], exclusive: [],
          writes: id === "a" ? ["src/**", "proof.txt"] : [id], evidence: id === "a" ? ["proof.txt"] : [] })),
      }));
      return { summary: "ok" };
    },
  });
  await first.run({ after: "planned-1" });
  const edit = (id: string) => ({ workspace }) => {
    const cwd = workspace.worktreePath;
    if (id === "a") {
      mkdirSync(join(cwd, "src"));
      writeFileSync(join(cwd, "warm"), "cached");
      writeFileSync(join(cwd, "proof.txt"), "ok");
    }
    if (id === "c") assert.equal(readFileSync(join(cwd, "warm"), "utf8"), "cached");
    writeFileSync(join(cwd, id === "a" ? "src/a" : id), id);
    return { work: id, remaining: [], status: "complete" };
  };
  const run = harness(definition, { ...input, thread: "origin" }, {
    "pool-cleanup-supervisor": { incident: "pool-cleanup", decision: "retry", reason: "Indexer finished", evidence: "Temporary file gone" },
    "progress-end": "ok", "progress-plan": "ok",
    "wave-1-worker-1": { status: "continue", work: "split", remaining: ["a"],
      helpers: [{ goal: "write a", writes: ["src/a", "proof.txt"] }, { goal: "overlap", writes: ["src/**"] }] },
    "wave-1-worker-1-helper-0": options => ({ ...edit("a")(options), work: "No processes are still running" }),
    "wave-1-worker-1-helpers-idle-notice": "ok",
    "wave-1-worker-1-helpers-idle": { choice: "resume" },
    "wave-1-worker-1-consolidate": ({ thread }) => {
      assert.equal(thread.threadId, "wave-1-worker-1");
      return { work: "verified", remaining: [], status: "complete" };
    },
    "wave-1-worker-2": edit("b"), "wave-3-worker-1": edit("c"), "wave-3-worker-2": edit("d"),
    "final-4-1-compliance": { verdict: "fulfilled", summary: "ok", obligations: [
      { requirement: "Greeting", planRefs: [1], source: "Spec", status: "fulfilled", evidence: "files" },
    ] },
  }, true);
  run.journal.set("wave-1-capacity", 6);
  run.journal.set("wave-3-capacity", 2);
  await run.run({ after: "wave-1-combine" });
  const residue = join(worktree, ".ralph/worktrees", run.journal.get("setup").poolId, "indexer.tmp");
  writeFileSync(residue, "");
  await run.run({ after: "pool-cleanup" });
  assert.equal(run.journal.get("pool-cleanup").outcome, "failed");
  rmSync(residue);
  assert.equal((await run.run()).outcome, "complete");
  assert.equal(run.journal.get("pool-cleanup-retry").outcome, "done");
  assert.deepEqual(run.trace.filter(e => e.kind === "ask").map(e => e.name), ["wave-1-worker-1-helpers-idle"]);
  assert.equal(git("rev-list", "--count", "main..greeting"), "2");
  assert.equal(git("worktree", "list").includes(".ralph/worktrees"), false);
});

for (const cleared of [true, false]) {
  test("v7 supervisor retries once and " + (cleared ? "recovers" : "exposes a persistent failure even if notification fails"), async t => {
    const { repo, git, root } = checkout(t);
    const worktree = join(root, "linked");
    git("worktree", "add", "-q", "-b", "greeting", worktree);
    const definition = await loadWorkflow("../ralph.ts");
    const run = harness(definition, { repo, worktree, spec: "hello.md", thread: "origin" }, {
      "setup-supervisor": { decision: "retry", incident: "setup:operation", reason: "Mount ready", evidence: "Mount verified" },
      "setup-recovery-1-notice": { outcome: "failed", reason: "offline" },
      "setup-recovery-1-decision": { choice: "stop" },
    });
    await run.run({ after: "setup" });
    assert.match(run.journal.get("setup").ralphOperationFailure, /ENOENT/);
    if (cleared) writeFileSync(join(repo, "hello.md"), "Greeting");
    const result = await run.run({ before: "models" });
    assert.ok(run.journal.has("setup-recovery-1"));
    assert.equal(run.trace.filter(e => e.kind === "ask").length, cleared ? 0 : 1);
    if (!cleared) assert.match(result.stopped, /setup failed.*ENOENT/);
  });
}

test("v7 dispatches six owners while reporting and repairs one failed slot before integration", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const workflow = await loadWorkflow("../ralph.ts");
  assert.equal(workflow.version, 7);
  const ids = ["a", "b", "c", "d", "e", "f"];
  const slots = new Map<string, string>();
  let reporting = false;
  const started = Promise.withResolvers<void>();
  const run = harness(workflow, { repo, worktree, spec: "hello.md", review: false, thread: "origin" }, {
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: ids.map(id => ({ kind: "add", reason: id, task: { ...task, id,
          gates: [{ id, command: "grep -qx ok " + id, resources: [] }] } })),
        acceptance: [{ id: "all", command: "cat a b c d e f" }], reason: "Greeting", visual: [],
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ids }],
        assignments: ids.map(id => ({ id, component: "app", highRisk: false, reads: [], exclusive: [], writes: [id] })),
      }));
      return { summary: "ready" };
    },
    "progress-plan": async () => {
      reporting = true;
      await started.promise;
      return "ok";
    },
    ...Object.fromEntries(ids.map((id, i) => ["wave-1-worker-" + (i + 1), ({ workspace }) => {
      const cwd = workspace.worktreePath;
      slots.set(id, cwd);
      writeFileSync(join(cwd, id), id === "b" ? "broken" : "ok");
      if (slots.size === 6) started.resolve();
      return { status: "complete", work: id, remaining: [] };
    }])),
    "wave-1-worker-2-local-repair": ({ thread }) => {
      assert.equal(thread.threadId, "wave-1-worker-2");
      writeFileSync(join(slots.get("b")!, "b"), "ok");
      return { status: "complete", work: "fixed b", remaining: [] };
    },
    "final-6-1-compliance": { verdict: "fulfilled", summary: "ok", obligations: [
      { requirement: "Greeting", planRefs: [1], source: "Spec", status: "fulfilled", evidence: "all six" },
    ] },
    "progress-end": "ok",
  }, true);
  run.journal.set("wave-1-capacity", 6);
  run.journal.set("wave-1-disk", 6);
  await run.run({ after: "wave-1-combine" });
  assert.ok(reporting);
  assert.equal(new Set(slots.values()).size, 6);
  assert.equal((await run.run()).outcome, "complete");
  assert.equal(git("rev-list", "--count", "main..greeting"), "1");
  for (const id of ids) assert.equal(readFileSync(join(worktree, id), "utf8"), "ok");
  assert.equal(git("worktree", "list").includes(".ralph/worktrees"), false);
});

test("v7 isolates all failed owners when integrated gates stall together", async t => {
  const { repo, root, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const ids = ["a", "b", "c", "d"];
  const edit = (id: string) => ({ workspace }) => {
    writeFileSync(join(workspace.worktreePath, id), id);
    return { status: "complete", work: id, remaining: [] };
  };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md", maxAttempts: 5 }, {
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: ids.map(id => ({ kind: "add", reason: id, task: { ...task, id,
          gates: [{ id, command: id === "c" || id === "d" ? "test -f missing" : "test -f " + id }] } })),
        acceptance: [{ id: "all", command: "cat a b c d" }], reason: "Greeting", visual: [],
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ids }],
        assignments: ids.map(id => ({ id, component: "app", highRisk: false, reads: [], exclusive: [], writes: [id] })),
      }));
      return { summary: "ready" };
    },
    "wave-1-worker-1": edit("a"), "wave-1-worker-2": edit("b"), "wave-1-worker-3": edit("c"),
    "wave-1-worker-4": edit("d"),
    ...Object.fromEntries([2, 3, 4].map(n => ["task-1-worker-" + n, { status: "complete", work: "retry", remaining: [] }])),
    "wave-2-worker-1": edit("a"), "wave-2-worker-2": edit("b"),
  });
  run.journal.set("wave-1-capacity", 4);
  run.journal.set("wave-2-capacity", 3);
  await run.run({ after: "wave-2-combine" });
  assert.deepEqual(run.journal.get("wave-2-combine").ids, ["a", "b"]);
});

for (const during of ["probe", "gate", "blocked", "escalate", "backoff"]) test(`serial owner and speculative peer share locks and settle on the committed base (${during})`, async t => {
  const { root, repo, git } = checkout(t);
  const worktree = join(root, "linked");
  git("worktree", "add", "-q", "-b", "greeting", worktree);
  writeFileSync(join(repo, "hello.md"), "Greeting");
  const waiting = during === "backoff";
  const ids = ["main", "peer", "reader", "measurement"];
  const command = `touch "${root}/started"; for i in {1..300}; do test -f "${root}/edited" && break; sleep .01; done; test -f "${root}/edited" && sleep .1 && touch "${root}/released"`;
  const probe = (command: string) => ({ status: "continue", work: "checking", remaining: ["verify"],
    probe: { command, resources: ["fixture"] } });
  const complete = during === "escalate" ? { status: "escalate", work: "requires public API changes", remaining: [] }
    : { status: "complete", work: "done", remaining: [] };
  const run = harness(await loadWorkflow("../ralph.ts"), { repo, worktree, spec: "hello.md", review: false, ...(waiting ? { thread: "origin" } : {}) }, {
    "progress-plan": "ok",
    "planner-1": () => {
      writeFileSync(join(worktree, ".ralph/hello.plan.json"), JSON.stringify({
        changes: ids.map(id => ({ kind: "add", reason: id, task: { ...task, id,
          gates: [{ id, command: id === "peer" ? "test -f main && test -f peer" : during === "gate" ? command : "test -f main" }] } })),
        acceptance: task.gates, guide: null, reason: "Greeting", visual: [],
        obligations: [{ requirement: "Greeting", source: "Spec", tasks: ids }],
        assignments: ids.map(id => ({ id, component: id, highRisk: false, reads: id === "reader" ? ["main"] : [], writes: [id],
          exclusive: id === "measurement" || waiting && id === "main" ? ["idle-host"] : ["fixture"], ...(id === "main" ? { serialReason: "local state" } : {}) })),
      }));
      return { summary: "planned" };
    },
    "planner-1-optimize": { updates: [] },
    "task-1-worker-1": () => {
      writeFileSync(join(worktree, "main"), "main");
      return waiting || during === "gate" ? complete : probe(command);
    },
    "task-1-ahead-worker-1": async ({ workspace }) => {
      if (waiting) {
        assert.ok(!run.journal.has("task-1-gates-1-recovery-1"));
        writeFileSync(join(workspace.worktreePath, "peer"), "peer");
        return { ...complete, work: "service still running" };
      }
      for (let i = 0; i < 300 && !existsSync(join(root, "started")); i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(existsSync(join(root, "started")));
      assert.notEqual(workspace.worktreePath, worktree);
      writeFileSync(join(workspace.worktreePath, "peer"), "peer");
      writeFileSync(join(root, "edited"), "");
      return probe(`test -f "${root}/released"`);
    },
    "task-1-worker-1-probe-1-0-resume": ({ brief }) => { assert.match(brief, /"code":0/); return complete; },
    "task-1-ahead-probe-1-0-resume": ({ brief, timeout }) => {
      assert.equal(timeout, "15 minutes");
      assert.match(brief, /"code":0/);
      return during === "blocked" ? { status: "blocked", work: "missing fixture", remaining: ["choose"] } : complete;
    },
    "task-1-ahead-idle-0-notice": "ok",
    "task-1-ahead-idle-0": { choice: "resume" },
    "task-task-1-ahead-0-blocked": { choice: "replan", reason: "use another fixture" },
  }, true);
  run.journal.set("task-1-ahead-capacity", 3);
  if (waiting) {
    run.journal.set("task-1-gates-1", { ralphOperationFailure: "Invalid timing. cancelled 0", timing: [] });
    const os = (await import("node:os")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const mock = t.mock.method(os, "cpus", () => [{ times: { user: 0, sys: 0, nice: 0, irq: 0 } }]);
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  }
  if (during === "escalate") {
    await run.run({ after: "failed-1" });
    const saved = JSON.parse(readFileSync(join(worktree, ".ralph/hello.backlog.json"), "utf8"));
    assert.deepEqual(saved.plan.assignments.filter(a => a.highRisk).map(a => a.id), ["main", "peer"]);
    assert.equal(git("-C", worktree, "status", "--porcelain"), "");
    return;
  }
  await run.run({ after: "task-1-commit" });
  if (waiting) {
    const steps = run.trace.map(e => e.name);
    assert.ok(steps.includes("task-1-gates-1-backoff"));
    assert.ok(steps.includes("task-1-ahead-idle-0"));
    assert.ok(steps.indexOf("task-1-ahead-idle-0") < steps.indexOf("task-1-gates-1-recovery-1"));
  }
  if (during === "blocked") {
    const after = "task-task-1-ahead-0-blocked-resume";
    assert.deepEqual(await run.run({ after }), { paused: { after } });
    assert.equal(run.journal.get(after), null);
    return;
  }
  await run.run({ after: "task-2-commit" });
  assert.equal(git("-C", worktree, "show", "HEAD:peer"), "peer");
  assert.ok(run.journal.has("wave-2-transplant") && run.journal.has("task-2-gates-1"));
});
