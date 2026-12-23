// The planner owns the dependency graph. Normal scheduling is local and stable in backlog order.
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as B from "./backlog.ts";
import type { ModelChoice } from "./council-core.ts";
import { localAgent } from "./delivery.ts";
import { headSha, onBranch, status } from "./git.ts";
import { io } from "./io.ts";
import { MAX_PATTERNS, patternsProblems, recordCovers } from "./records.ts";
import { Change, Gate, DispatchDone, Json, Selection, type Setup } from "./schemas.ts";
import { slotsOf, capacity } from "./quota.ts";
import { readyTasks, waveCandidates } from "./waves.ts";
import { skills } from "./skills.ts";

export function validResource(path: string) {
  const base = path.replace(/\/\*\*$/, "");
  return !!base && path === path.trim() && !/[\\*\0]/.test(base) && base.split("/").every(p => p && p !== "." && p !== "..");
}

export function covers(scope: string, path: string) {
  return scope === path || scope.endsWith("/**") && path.startsWith(scope.slice(0, -2));
}

const paths = Schema.Array(Schema.String);
const assignmentFields = {
  id: Schema.String, component: Schema.String, highRisk: Schema.Boolean, serialReason: Schema.optional(Schema.String),
  evidence: Schema.optional(paths), submodules: Schema.optional(paths),
};
const coverageFields = {
  probeEnv: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
  obligations: Schema.Array(Schema.Struct({ requirement: Schema.String, source: Schema.String, tasks: Schema.Array(Schema.String) })),
  assignments: Schema.Array(Schema.Struct({ ...assignmentFields,
    reads: Schema.optional(paths), writes: Schema.optional(paths), exclusive: Schema.optional(paths) })),
  visual: Schema.Array(Schema.Struct({
    id: Schema.String, surface: Schema.Literals(["web", "tui", "desktop"]),
    references: Schema.optional(Schema.Array(Schema.String)),
    scenario: Schema.String, tasks: Schema.Array(Schema.String),
  })),
  deferUntilApproval: Schema.optional(Schema.Array(Schema.String)),
  checkpoints: Schema.optional(Schema.Array(Schema.Struct({ gate: Schema.String, after: Schema.Array(Schema.String) }))),
};
const Coverage = Schema.Struct(coverageFields);

// Journal the limits with the plan so a replay keeps the original batch boundaries.
export type Plan = typeof Coverage.Type & { limits?: { tasks: number; lines: number; crossComponent?: boolean } };

export function nextTask(backlog: B.Backlog) {
  const done = new Set(backlog.tasks.filter(t => t.status === "done").map(t => t.id));
  return backlog.tasks.find(t => t.status === "pending" && t.dependsOn.every(id => done.has(id)));
}

/** Adds every problem of the plan to `problems`. */
function checkPlan(backlog: B.Backlog, plan: Plan, problems: string[]) {
  const names = new Set<string>();
  for (const { name, value } of plan.probeEnv ?? []) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || names.has(name) || value.includes("\0"))
      problems.push("Use unique shell variable names and literal values in probeEnv.");
    names.add(name);
  }
  if (!backlog.acceptance?.length) problems.push("Set acceptance commands for the whole spec.");
  const active = new Set(backlog.tasks.filter(t => t.status !== "obsolete").map(t => t.id));
  const pending = backlog.tasks.filter(t => t.status === "pending");
  const assigned = new Set(pending.map(t => t.id));
  for (const { id, component, reads, writes, exclusive, serialReason, evidence } of plan.assignments) {
    for (const path of evidence ?? []) {
      if (patternsProblems([path]).length || /[\\*?]/.test(path) || path.split("/").includes(".git") ||
          !backlog.records?.some(pattern => recordCovers(pattern, path))) {
        problems.push(`${id}: supply an exact evidence path covered by records: ${path}`);
      }
    }
    for (const gate of pending.find(t => t.id === id)?.gates ?? []) {
      if (gate.inputs && (!gate.reusable || !gate.inputs.length || gate.inputs.some(path => !validResource(path))))
        problems.push(`${id}: gate ${gate.id} inputs require reusable and explicit tracked paths or directory/**`);
      if (gate.resources?.some(key => !exclusive?.includes(key)))
        problems.push(`${id}: gate ${gate.id} resources must be a subset of exclusive`);
    }
    if (!reads || !writes || !exclusive || (!writes.length && !serialReason?.trim())) {
      problems.push(`${id}: supply reads, writes and exclusive arrays and justify serial work without edits.`);
    }
    for (const path of [...reads ?? [], ...writes ?? []]) {
      if (!validResource(path)) {
        problems.push(`${id}: invalid resource ${path}. Use relative paths or directory/**.`);
      }
    }
    if (exclusive?.some(key => !key || key !== key.trim() || key === "local:" || key === "local:idle-host")) problems.push(`${id}: invalid exclusive resource.`);
    if (!assigned.delete(id) || !component.trim()) problems.push(`Invalid or duplicate pending task assignment: ${id}`);
  }
  if (assigned.size) problems.push(`Missing assignments: ${[...assigned].join(", ")}`);
  if (!plan.obligations.length) problems.push("List the spec obligations and their sources.");
  const covered = new Set<string>();
  for (const { requirement, source, tasks } of plan.obligations) {
    if (!requirement.trim() || !source.trim() || !tasks.length || tasks.some(id => !active.has(id))) {
      problems.push(`Each obligation needs a source and live task IDs: ${requirement}`);
    }
    for (const id of tasks) covered.add(id);
  }
  for (const task of pending) {
    if (!task.specRefs.some(ref => ref.trim()) || !task.expectedResult.trim()) problems.push(`Missing criteria or spec references for ${task.id}`);
    if (!covered.has(task.id)) problems.push(`No obligation covers ${task.id}`);
  }
  const scenes = new Set<string>();
  if (!Array.isArray(plan.visual)) problems.push("Set visual to an array, empty only for non-UI work.");
  else for (const { id, scenario, tasks } of plan.visual) {
    if (!id.trim() || scenes.has(id) || !scenario.trim() || !tasks.length || tasks.some(t => !active.has(t))) {
      problems.push(`Invalid or duplicate visual scenario: ${id}`);
    }
    scenes.add(id);
  }
  const gates = new Set(backlog.acceptance?.map(g => g.id));
  const deferred = new Set(plan.deferUntilApproval);
  if ([...deferred].some(id => !gates.has(id)) || (deferred.size > 0 && deferred.size === gates.size)) {
    problems.push("Defer only a subset of known acceptance gates.");
  }
  for (const { gate, after } of plan.checkpoints ?? []) {
    if (!gates.delete(gate) || after.some(id => !active.has(id))) problems.push(`Invalid or duplicate checkpoint: ${gate}`);
  }
  // Detect cycles and obsolete dependencies even when some other task is ready.
  const blocked = new Set(pending.map(t => t.id));
  while (blocked.size) {
    const count = blocked.size;
    for (const task of pending) {
      if (task.dependsOn.every(id => active.has(id) && !blocked.has(id))) blocked.delete(task.id);
    }
    if (count === blocked.size) {
      problems.push(`Unresolvable dependencies: ${[...blocked].join(", ")}`);
      return;
    }
  }
}

/** Check and apply the planner's answer, or say everything that is wrong with it. */
export function applyPlan(backlog: B.Backlog, raw: any, specDigest: string, cycle: number): { error: string } | { backlog: B.Backlog; plan: Plan } {
  const problems: string[] = [];
  const decode = <S extends Parameters<typeof Schema.decodeUnknownSync>[0]>(schema: S) => {
    try {
      return Schema.decodeUnknownSync(schema, { errors: "all" })(raw);
    } catch (cause) {
      problems.push(String(cause));
      return raw;
    }
  };
  raw = { acceptance: null, guide: null, ...raw };
  const selection = decode(Selection) as B.Selection;
  const { obligations, assignments, checkpoints, visual, deferUntilApproval, probeEnv } = decode(Coverage) as Plan;
  const plan = {
    obligations, assignments: !problems.length ? assignments.map(a =>
      a.evidence?.length && a.writes ? { ...a, writes: [...new Set([...a.writes, ...a.evidence])] } : a) : assignments,
    ...(probeEnv ? { probeEnv } : {}), visual, limits: { tasks: 6, lines: 1000, crossComponent: true },
    ...(deferUntilApproval ? { deferUntilApproval } : {}), ...(checkpoints ? { checkpoints } : {}),
  };
  const misshapen = problems.length > 0;
  try {
    const next = B.applySelection(backlog, selection, specDigest, cycle, problems);
    checkPlan(next, plan, problems);
    if (backlog.specDigest === specDigest) {
      for (const prior of backlog.plan?.visual ?? []) {
        if (!visual?.some(v => v.id === prior.id)) problems.push(`Retain visual scenario ${prior.id} on replan.`);
      }
    }
    if (!problems.length) return { backlog: next, plan };
  } catch (cause) {
    // Checks past the first misshapen value may throw; the schema errors already cover it.
    if (!misshapen) throw cause;
  }
  return { error: problems.join("\n") };
}

export function plan(cycle: number, setup: typeof Setup.Type, specPath: string, head: string, backlog: B.Backlog,
  model: ModelChoice, reason: string, providerPrompts: boolean, step = T3.step, workerProvider?: string) {
  return Effect.gen(function* () {
    const { worktree, specId, specDigest } = setup;
    const dir = join(worktree, ".ralph");
    const file = join(dir, `${specId}.plan.json`);
    const provider = providerPrompts ? model.instanceId : undefined;
    const incremental = !!(backlog.plan && backlog.specDigest === setup.specDigest);
    const scope = `Static analysis only. Read files, references, Git history and existing evidence.
Define gates in the plan. Never run gates, builds, tests, benchmarks, project scripts or background jobs,
even on samples or to check syntax or configuration (cargo nextest show-config can compile the workspace).
Schedule any needed runtime investigation as a task. Ralph validates the plan after you return.
Do not run the validator yourself, create scratch files, edit code, commit or delegate. Only write ${file}.`;
    const context = join(dir, specId + ".planner-context.json");
    const brief = plannerBrief(setup, specPath, context, scope, reason, incremental, provider);

    // A cancelled run may have left a complete but stale answer in this worktree.
    yield* step(`planner-${cycle}-prepare`, { returns: Schema.Null }, io(async () => {
      await rm(file, { force: true });
      await rm(context, { force: true });
      await writeFile(context, JSON.stringify(plannerContext(backlog)), { flag: "wx", mode: 0o600 });
      return null;
    }));
    let rejection = "";
    let thread: Parameters<typeof T3.agent>[1]["thread"];
    for (const suffix of ["", "-retry"]) {
      const name = `planner-${cycle}${suffix}`;
      const reply = yield* localAgent(dir, T3.agent.try, step)(name, thread ? {
        thread, brief: `${scope}
Correct every problem below in the rejected plan at ${file}, check it against the limits in your first brief and return { summary }.\n${rejection.slice(0, 16_000)}`,
        returns: DispatchDone, timeout: "2 hours",
      } : {
        project: setup.repo, workspace: { type: "existing_worktree", worktreePath: worktree },
        runtimeMode: "full-access", model, title: `ralph ${specId}: plan ${cycle}`,
        brief, returns: DispatchDone, timeout: "2 hours",
      });
      if (reply.outcome === "failed") {
        rejection = reply.reason;
        continue;
      }
      thread = reply.thread;
      const answer = yield* step(`${name}-apply`, { returns: Json }, io(async () => {
        await onBranch(worktree, setup.branch);
        if (await headSha(worktree) !== head || await status(worktree)) throw new Error("Checkout changed during planning.");
        if (B.digest(await readFile(specPath, "utf8")) !== specDigest) throw new Error("Spec changed during planning.");
        try {
          const raw = JSON.parse(await readFile(file, "utf8"));
          if (raw.delta === true && !incremental) return { error: "No compatible plan. Return a full plan." };
          const pending = new Set(backlog.tasks.filter(t => t.status === "pending").map(t => t.id));
          const answer = incremental && raw.delta === true ? {
            ...backlog.plan, assignments: backlog.plan!.assignments.filter(a => pending.has(a.id)),
            guide: null, acceptance: null, ...raw,
          } : raw;
          const applied = applyPlan(backlog, answer, specDigest, cycle);
          if (!("error" in applied)) {
            if (incremental && raw.delta === true) {
              for (const old of backlog.acceptance ?? []) {
                if (!applied.backlog.acceptance?.some(g => g.id === old.id && g.command === old.command &&
                    g.cwd === old.cwd && g.timeoutMs === old.timeoutMs &&
                    (!old.resources?.includes("idle-host") || g.resources?.includes("idle-host")))) {
                  return { error: "Delta changed or dropped acceptance gate: " + old.id };
                }
              }
              for (const old of backlog.plan!.obligations) {
                if (!applied.plan.obligations.some(o => o.requirement === old.requirement && o.source === old.source)) {
                  return { error: "Delta dropped an obligation: " + old.requirement };
                }
              }
            }
            for (const scene of applied.plan.visual) {
              for (const path of scene.references ?? []) {
                const file = await stat(resolve(worktree, path)).catch(() => null);
                if (!file?.isFile() || !file.size) {
                  return { error: `Visual ${scene.id}: missing or empty reference ${path}. List only verified files. Preserve explicit spec requirements.` };
                }
              }
            }
          }
          return JSON.parse(JSON.stringify(applied));
        } catch (cause) {
          return { error: String(cause).slice(0, 2000) };
        }
      })) as { error: string } | { backlog: B.Backlog; plan: Plan };
      if (!("error" in answer)) {
        if (workerProvider) return yield* optimize(answer, workerProvider, worktree, name, reply.thread, step, setup.resourcePhases);
        return answer;
      }
      rejection = answer.error;
    }
    return { error: `Planner answer rejected: ${rejection.slice(0, 2000)}` };
  });
}

function plannerContext(backlog: B.Backlog) {
  const pending = new Set(backlog.tasks.filter(t => t.status === "pending").map(t => t.id));
  return {
    tasks: backlog.tasks.map(({ id, title, status, commit, reviews, history, progress, ...task }) =>
      status === "pending" ? { id, title, status, ...task, lastEvent: history.at(-1) } : { id, title, status, commit }),
    human: B.humanNotes(backlog), findings: backlog.findings, finalGaps: backlog.finalGaps,
    handoffs: Object.fromEntries(Object.entries(backlog.handoffs).filter(([id]) => pending.has(id))),
    probeEnv: backlog.plan?.probeEnv, assignments: backlog.plan?.assignments.filter(a => pending.has(a.id)), guide: backlog.guide,
    visual: backlog.plan?.visual, checkpoints: backlog.plan?.checkpoints, deferUntilApproval: backlog.plan?.deferUntilApproval,
    acceptance: backlog.acceptance, records: backlog.records, obligations: backlog.plan?.obligations,
    discardedFindings: backlog.discardedFindings, deferredMinors: backlog.deferredMinors,
  };
}

function plannerBrief(setup: typeof Setup.Type, specPath: string, context: string, scope: string, reason: string,
  incremental: boolean, provider?: string) {
  const assignments = Schema.Array(Schema.Struct({ ...assignmentFields, reads: paths, writes: paths, exclusive: paths }));
  const contract = Schema.Struct({
    changes: Schema.Array(Change), reason: Schema.String,
    guide: Schema.optional(Schema.NullOr(Schema.String)),
    acceptance: Schema.optional(Schema.NullOr(Schema.Array(Gate))),
    records: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    ...coverageFields, assignments,
    ...(incremental ? {
      delta: Schema.optional(Schema.Boolean),
      assignments: Schema.optional(assignments),
      obligations: Schema.optional(coverageFields.obligations),
      visual: Schema.optional(coverageFields.visual),
    } : {}),
  });
  return `Plan independently verifiable outcomes for ${setup.specId}. ${reason}
${scope}
${setup.codegraph ? "Use codegraph_explore or codegraph explore FIRST for ownership, dependencies and callers in this indexed checkout. Fall back to targeted searches for gaps." : "Use targeted searches for ownership and critical contracts."}
Read ${context}, the spec at ${specPath} and .ralph/notes.md if present.
For detailed history, consult only relevant sections of ${B.fileOf(setup.worktree, setup.specId)}.
Do not inspect Ralph internals to learn scheduling. Leave probes, detailed design and capture recipes to workers and inspectors.
Write one JSON object, then return {summary}. Ralph prioritizes the longest dependency chain and dispatches up to six compatible objectives.
${incremental ? "Prefer delta:true and only changed fields. Omitted fields inherit the prior plan except completed assignments. Supplied lists replace whole lists. Preserve acceptance commands and exact obligation text and sources. Return a full plan for broad changes." : "Provide a full plan including obligations, assignments and visual. Update the backlog if the spec changed."}
${JSON.stringify(Schema.toJsonSchemaDocument(contract))}

- Preserve completed work. Map every obligation to live task IDs and a source. Cover all pending work.
  Add tasks for finalGaps. Reopen discarded or deferred findings only with new evidence or an unmet requirement.
  Preserve human decisions and checks. Cite mandatory approvals with their source and trigger.
  A test failure or unknown cause needs investigation. Do not invent a stop or retry to erase failure.
- Reconsider inherited dependencies and serial reasons. Regroup pending tasks while preserving requirements.
  dependsOn means a required result, never shared tools. Keep the graph acyclic. Never reuse IDs.
  Supply specRefs, expectedResult and focused bash gates leaving git status unchanged.
  Keep full acceptance gates. Omit guide, records or acceptance to preserve them. Titles ≤${B.MAX_TITLE}, guide ≤${B.MAX_GUIDE} characters.
- Assign exactly once per pending ID. Supply reads (critical shared contracts only), writes (owned paths or dir/**) and exclusive (resource names), even if empty.
  List instructions as reads only if edits to them can invalidate this work. Always follow applicable instructions.
  Prefer the narrowest accurate write scopes. Separate shared integration points from independent work.
  Use local:<key> in exclusive for outputs or state proven private to each checkout. Reassess inherited locks.
  Keep plain keys for shared paths, devices, services, ports, caches and uncertain ownership. Never localize idle-host.
  Capture required non-secret project environment defaults in probeEnv as literal name/value pairs from
  project instructions, pinned tools and gates. Never copy ambient credentials. Leave task-specific overrides to commands.
  Workers can delegate, request local builds and shared operations through probes. Use serialReason only when implementation needs the main checkout, including submodule edits.
  List required read-only submodules by gitlink path. Use exact ignored evidence paths covered by records (≤${MAX_PATTERNS} patterns, *, ?, **).
  Evidence counts as writes. Without edits or evidence explain serialReason. Include gates for evidence.
  High risk means production security, persistence, migrations, concurrency or public contract changes. Honor escalations.
- A gate inherits exclusive or narrows it with resources. Use [] only for cheap isolated slot checks. Never use [] for shared measurements or expensive suites.
  To run deterministic checks early, set reusable:true and inputs listing ALL tracked inputs (paths or directory/**),
  including configuration and dependencies. Only for checkout-independent commands without side effects or mutable inputs.
  Omit inputs for integrated suites, measurements, generated files or uncertain dependencies.
  Reserve idle-host only for sensitive measurements. Keep setup, validation and reporting separate when possible. Mark reusable only for deterministic read-only gates on tracked inputs and fixed environment.
  Checkpoints name acceptance gate IDs and prerequisites. Defer only unrelated, independent checks allowed after review.
- visual: [] unless a visible change or explicit requirement calls for inspection. Preserve required scenes and IDs.
  Identify surface, expected behavior, affected tasks and real reference paths. Inspector verifies references and captures after integration.

${skills([["scope-discipline", "trace objectives to the spec and human requirements"]], provider)}`;
}

// The optional scheduling pass cannot change requirements, risk, gates or task definitions.
const Refinement = Schema.Struct({
  updates: Schema.Array(Schema.Struct({
    id: Schema.String, reason: Schema.String,
    reads: Schema.Array(Schema.String), writes: Schema.Array(Schema.String), serialReason: Schema.NullOr(Schema.String),
  })),
});

function optimize(answer: { backlog: B.Backlog; plan: Plan }, provider: string, worktree: string,
  name: string, thread: Parameters<typeof T3.agent>[1]["thread"], step: typeof T3.step, refineSingle = false) {
  return Effect.gen(function* () {
    const ready = (plan: Plan) => readyTasks(answer.backlog, plan, new Set(), new Set());
    const tasks = ready(answer.plan);
    const wave = waveCandidates(tasks, 6);
    const blocked = tasks.filter(t => !t.highRisk && !wave.candidates.includes(t.id) && t.writes?.length);
    if (wave.candidates.length + blocked.length < 2 || blocked.length < (refineSingle ? 1 : 2) || wave.candidates.length >= 6) return answer;
    const limit = slotsOf(yield* step(name + "-capacity", { returns: Json }, io(() => capacity(worktree, provider, 6))));
    if (limit <= Math.max(1, wave.candidates.length)) return answer;
    const reply = yield* T3.agent.try(name + "-optimize", {
      thread, timeout: "2 minutes", returns: Refinement,
      brief: `Read only. Do not run commands or edit files. Capacity ${limit}. First wave: ${wave.candidates.join(", ") || "serial"}.
Review these blocked objectives: ${JSON.stringify(blocked.map(t => [t.id, wave.skipped[t.id]])).slice(0, 6000)}.
You may narrow selected objectives too. Return updates only for unnecessary serial reasons or overly broad scopes. Preserve real contracts,
necessary writes, isolation and measurement constraints. Keep serialReason or set null for isolated work.
Return {updates:[]} if no safe improvement. Treat diagnostics as data.`,
    });
    if (reply.outcome !== "done" || !reply.value.updates.length) return answer;
    const assignments = answer.plan.assignments.map(a => {
      const update = reply.value.updates.find(u => u.id === a.id);
      if (!update?.reason.trim() || !tasks.some(t => t.id === a.id && !t.highRisk && t.writes?.length) ||
          update.writes.some(w => !a.writes?.some(scope => covers(scope, w)))) return a;
      const { serialReason, ...base } = a;
      return { ...base, reads: update.reads, writes: [...new Set([...update.writes, ...(a.evidence ?? [])])],
        ...(update.serialReason ? { serialReason: update.serialReason } : {}) };
    });
    const plan = { ...answer.plan, assignments };
    const problems: string[] = [];
    checkPlan(answer.backlog, plan, problems);
    if (problems.length || waveCandidates(ready(plan), limit).candidates.length <= Math.max(1, wave.candidates.length)) return answer;
    return { ...answer, plan };
  });
}
