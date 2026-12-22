// The planner owns the dependency graph. Normal scheduling is local and stable in backlog order.
import { readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as B from "./backlog.ts";
import type { ModelChoice } from "./council-core.ts";
import { localAgent } from "./delivery.ts";
import { headSha, onBranch, status } from "./git.ts";
import { io } from "./io.ts";
import { MAX_PATTERNS, patternsProblems } from "./records.ts";
import { DispatchDone, Json, Selection, type Setup } from "./schemas.ts";
import { investigation, skills } from "./skills.ts";

export function validResource(path: string) {
  const base = path.replace(/\/\*\*$/, "");
  return !!base && path === path.trim() && !/[\\*\0]/.test(base) && base.split("/").every(p => p && p !== "." && p !== "..");
}

export function covers(scope: string, path: string) {
  return scope === path || scope.endsWith("/**") && path.startsWith(scope.slice(0, -2));
}

const Coverage = Schema.Struct({
  obligations: Schema.Array(Schema.Struct({ requirement: Schema.String, source: Schema.String, tasks: Schema.Array(Schema.String) })),
  assignments: Schema.Array(Schema.Struct({ id: Schema.String, component: Schema.String, highRisk: Schema.Boolean, parallel: Schema.optional(Schema.Boolean),
    reads: Schema.optional(Schema.Array(Schema.String)), writes: Schema.optional(Schema.Array(Schema.String)),
    exclusive: Schema.optional(Schema.Array(Schema.String)), serialReason: Schema.optional(Schema.String),
    evidence: Schema.optional(Schema.Array(Schema.String)),
    submodules: Schema.optional(Schema.Array(Schema.String)) })),
  visual: Schema.Array(Schema.Struct({
    id: Schema.String, surface: Schema.Literals(["web", "tui", "desktop"]),
    references: Schema.optional(Schema.Array(Schema.String)),
    scenario: Schema.String, tasks: Schema.Array(Schema.String),
  })),
  deferUntilApproval: Schema.optional(Schema.Array(Schema.String)),
  checkpoints: Schema.optional(Schema.Array(Schema.Struct({ gate: Schema.String, after: Schema.Array(Schema.String) }))),
});

// Journal the limits with the plan so a replay keeps the original batch boundaries.
export type Plan = typeof Coverage.Type & { limits?: { tasks: number; lines: number; crossComponent?: boolean } };

export function nextTask(backlog: B.Backlog, plan?: Plan, ids: readonly string[] = []) {
  const done = new Set(backlog.tasks.filter(t => t.status === "done").map(t => t.id));
  const ready = backlog.tasks.filter(t => t.status === "pending" && t.dependsOn.every(id => done.has(id)));
  if (!ready.length || !ids.length || !plan?.limits?.crossComponent) return ready[0];
  const byId = new Map(plan.assignments.map(a => [a.id, a]));
  const lastComp = byId.get(ids[ids.length - 1])?.component;
  const ordinary = ready.filter(t => !byId.get(t.id)?.highRisk);
  return ordinary.find(t => byId.get(t.id)?.component === lastComp) ?? ordinary[0] ?? ready[0];
}

/** Adds every problem of the plan to `problems`. */
function checkPlan(backlog: B.Backlog, plan: Plan, problems: string[], requireResources: boolean) {
  if (!backlog.acceptance?.length) problems.push("Set acceptance commands for the whole spec.");
  const active = new Set(backlog.tasks.filter(t => t.status !== "obsolete").map(t => t.id));
  const pending = backlog.tasks.filter(t => t.status === "pending");
  const assigned = new Set(pending.map(t => t.id));
  for (const { id, component, reads, writes, exclusive, serialReason, evidence } of plan.assignments) {
    for (const path of evidence ?? []) {
      if (patternsProblems([path]).length || /[\\*?]/.test(path) || path.split("/").includes(".git") ||
          !backlog.records?.includes(path) || !writes?.includes(path)) {
        problems.push(`${id}: evidence needs exact relative paths in records and writes: ${path}`);
      }
    }
    for (const gate of pending.find(t => t.id === id)?.gates ?? []) {
      if (gate.resources?.some(key => !exclusive?.includes(key)))
        problems.push(`${id}: gate ${gate.id} resources must be a subset of exclusive`);
    }
    if (requireResources || reads || writes || exclusive || serialReason !== undefined) {
      if (!reads || !writes || !exclusive || (!writes.length && !serialReason?.trim())) {
        problems.push(`${id}: supply reads, writes and exclusive arrays and justify serial work without edits.`);
      }
      for (const path of [...reads ?? [], ...writes ?? []]) {
        if (!validResource(path)) {
          problems.push(`${id}: invalid resource ${path}. Use relative paths or directory/**.`);
        }
      }
      if (exclusive?.some(key => !key || key !== key.trim())) problems.push(`${id}: invalid exclusive resource.`);
    }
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
    const stall = task.history.findLast(h => h.event === "stall");
    if (stall && stall.definition === B.definitionOf(task)) problems.push(`Revise the stalled task ${task.id} before retrying.`);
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
export function applyPlan(backlog: B.Backlog, raw: any, specDigest: string, cycle: number, requireResources = false): { error: string } | { backlog: B.Backlog; plan: Plan } {
  const problems: string[] = [];
  const decode = <S extends Parameters<typeof Schema.decodeUnknownSync>[0]>(schema: S) => {
    try {
      return Schema.decodeUnknownSync(schema, { errors: "all" })(raw);
    } catch (cause) {
      problems.push(String(cause));
      return raw;
    }
  };
  const selection = decode(Selection) as B.Selection;
  const { obligations, assignments, checkpoints, visual, deferUntilApproval } = decode(Coverage) as Plan;
  const plan = {
    obligations, assignments, visual, limits: { tasks: 6, lines: 1000, crossComponent: true },
    ...(deferUntilApproval ? { deferUntilApproval } : {}), ...(checkpoints ? { checkpoints } : {}),
  };
  const misshapen = problems.length > 0;
  try {
    const next = B.applySelection(backlog, selection, specDigest, cycle, problems);
    checkPlan(next, plan, problems, requireResources);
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
  model: ModelChoice, reason: string, providerPrompts: boolean, v5 = false, step = T3.step) {
  return Effect.gen(function* () {
    const { worktree, specId, specDigest } = setup;
    const dir = join(worktree, ".ralph");
    const file = join(dir, `${specId}.plan.json`);
    const provider = providerPrompts ? model.instanceId : undefined;
    const incremental = v5 && cycle > 1 && backlog.plan && backlog.specDigest === setup.specDigest;
    const scope = `Static analysis only. Read files, references, Git history and existing evidence.
Define gates in the plan. Never run gates, builds, tests, benchmarks, project scripts or background jobs,
even on samples or to check syntax or configuration (cargo nextest show-config can compile the workspace).
Schedule any needed runtime investigation as a task. Ralph validates the plan after you return.
Do not run the validator yourself, create scratch files, edit code, commit or delegate. Only write ${file}.`;
    const brief = `Plan all work for ${specId}.
${scope}
Reason for planning: ${reason}
Read the full spec at ${specPath} and the current backlog at ${B.fileOf(worktree, specId)}.
Read all human notes, finalGaps, findings and relevant history. Check .ralph/notes.md if present.
Never invent human approval requirements. For each mandatory human stop cite the exact spec,
project rule or explicit human decision and its trigger. Remove unsupported stops inherited from
earlier plans. A failed test, timeout or unknown cause calls for investigation, not permission.
Pause only the affected change and schedule diagnosis, in-scope repair and independent work.
Keep approved settings and checks intact. Never retry to erase a failure.
Return { summary } after writing one complete JSON object to that file.

${setup.poolId ? `Optimize time to verified completion. Plan substantial independently verifiable objectives.
Workers decide internal steps and can request parallel helpers, build and probe locally in detached worktrees.
Declare reads for significant shared inputs only. Use writes for actual edits. A task may publish ignored files
via evidence: list each exact new or updated file also in records and writes. No directories or wildcards.
A gate may narrow exclusive to resources (subset, [] for independent commands). Mark reusable:true only
for deterministic read-only gates depending solely on tracked sources and fixed environment, with identical locks to share a run, without mutable
artifacts or services. Keep benchmarks and stateful checks fresh. Use serialReason for actual shared-state
implementation, not merely validation or producing evidence.` : ""}
${v5 ? `For EVERY assignment supply reads, writes and exclusive (string arrays). Omit legacy parallel.
Cover ${setup.poolId ? "shared inputs" : "every input"} in reads and every edited path in writes with repo-relative paths or directory/**.
Include shared config and generated sources. Logical resource names may supplement these paths.
Use dependsOn for required ordering. Separate independent tracked edits from investigations.
exclusive names resources held only during this task's gates and metric, including shared output
directories, services, ports and measurement environments. Use identical names for the same resource,
[] only when safe concurrently. Move validation into gates so workers can edit in isolation.
Give serialReason only when implementation itself requires shared state, ${setup.poolId ? "" : "local evidence, "}submodule
edits or other non-isolated work. Explain the concrete conflict. Required if writes is empty.
For read-only dependencies list required gitlink paths in the assignment's optional submodules array.
Only list paths needed by that worker. Missing objects may require a download. Declare dependencies explicitly.
The scheduler prioritizes the longest remaining chain. Use cheap focused task gates and put shared
expensive checks at checkpoints or acceptance when the spec allows it. Do not weaken a required gate.` : ""}
${incremental ? `For a local correction prefer a delta. Return delta:true, select, reason, changes and
only changed plan fields. Omitted coverage, checkpoints and settings stay in force. Assignments
for completed tasks drop automatically. Each supplied list replaces the whole field. Include all
obligations, acceptance gates, visual scenes and checkpoints when replacing those lists. New tasks
require full pending assignments and updated obligations. Preserve prior requirements and sources.
Use a full plan for changes to existing acceptance commands or broad scope changes.` : ""}
Write the selection fields defined below and add obligations, assignments, visual and optional checkpoints
at the same top level. The schema describes the selection portion only.
${JSON.stringify(Schema.toJsonSchemaDocument(Selection))}

- changes: preserve completed work. Plan one verifiable outcome per task, grouping related code,
  callers and checks. Group fixes with the same root cause and check related interactions within scope.
  Cite spec sections in specRefs and describe observable expectedResult.
  Keep dependencies acyclic. Redirect dependents when replacing tasks. Use recorded evidence to diagnose stalls before
  changing a definition. For every late addition cite the original requirement, evidence of the
  gap and why existing tasks cannot cover it. If finalGaps is nonempty, add tasks to close them. Defer unrelated follow-ups.
  For the same spec, respect discardedFindings even at closure. Cite new evidence, relevant code
  changes or increased impact to reopen one. A discard never waives a verified spec gap.
  Keep deferredMinors out of the plan unless finalGaps requests repair or new evidence changes their impact.
- select: any ready task ID, or null if no pending tasks. ${v5 ? "Ralph chooses the longest dependency chain first." : `The scheduler picks the first ready task
  in backlog order, continuing an open ordinary batch with ready ordinary tasks (preferring the same
  component) before switching to a highRisk task.`} Each task needs focused bash gates that leave git status unchanged.
  Include explicit gates for required ignored outputs.
- acceptance: full project checks that leave git status unchanged. guide: shared constraints. records: patterns for required outputs
  outside git. Use null to keep existing values. Acceptance is required now.
- obligations: [{requirement, source, tasks: [task IDs]}] for every spec obligation, including work
  already done. Cite the source. Map each to one or more done or pending tasks. Cover every pending task.
- assignments: [{id, component, highRisk${v5 ? ", reads, writes, exclusive, serialReason?" : ""}}] exactly once per pending task. Use a coarse component name
  (subsystem or crate, not one per task) for related work. Reassess every pending task on each plan,
  including inherited and split tasks. Never copy risk from the component, parent or neighboring tasks.
  Set highRisk only when the expected production change alters security, persistence/storage format,
  migrations, concurrency, or an external/public contract (wire protocol, CLI, HTTP, RPC, or published
  library API—not internal crate-to-crate pub helpers or UI wiring).
  Auditing tests of those systems, collecting evidence or documenting results alone is ordinary.
  Honor concrete worker escalations while the sensitive change is still required.
- visual: [{id, surface ("web", "tui" or "desktop"), scenario, references: [file paths], tasks: [task IDs]}]. Required. Use [] only when there is no visible UI.
  Include existing completed surfaces, one stable ID per reference or distinct user flow. Keep IDs on replan.
  Open each reference before requiring a comparison, including inherited ones. List exact local files
  (absolute or relative to the worktree) in references and name the state each actually shows in scenario.
  Never infer an open preview from a closed control or a filename. For states without a matching reference,
  use [] and specify observable behavior and fresh captures. Keep explicit spec comparisons mandatory:
  if their evidence is missing, identify the missing state and source for the inspector. Never invent a baseline.
  Specify surface, viewport or terminal size, synthetic fixture, actions, expected
  first screen and degraded states. Link all tasks affecting it, including repairs and shared layout changes.
  Specify existing fixtures and capture commands for the inspector. A document saying pass is not a visual gate.
- deferUntilApproval: optional list of acceptance gate IDs for localized repairs after a final review.
  Only defer independent, unrelated checks allowed to run after review. Keep affected checks, prerequisites,
  previous failures and required pre-review gates early. Omit for shared changes or uncertain impact.
- checkpoints: optional [{gate, after: [task IDs]}] for acceptance gates useful at batch boundaries.
  Name each by acceptance gate ID once, listing all prerequisite tasks. Leave final-only gates out.

Limits. An answer that breaks any of these is rejected, and a second rejection ends the run:
${v5 ? `- reads and writes use literal relative paths, no empty, "." or ".." segments or backslashes.
  Only a trailing /** may contain stars. Use nonempty exclusive keys and trim all resource names.
  When a measurement needs an idle host, give every competing validation the same exclusive key.
` : ""}- guide: at most ${B.MAX_GUIDE} characters.
- records: at most ${MAX_PATTERNS} patterns of 1 to 200 characters, relative to the checkout root, without empty,
  "." or ".." parts and never under .ralph/ or .git/. Combine files with *, ? and ** (any folders).
- Task IDs: letters, digits, ".", "_" and "-", starting with a letter or digit, at most 128 characters. Never
  reuse an ID, even of a done or obsolete task. Titles: 1 to ${B.MAX_TITLE} characters.
- Tasks and acceptance: at least one gate each, with unique gate IDs and nonempty commands. A gate's cwd is a
  folder inside the checkout, relative to its root. Omit cwd to use the root; never set it to null.
- Changes: each needs a reason, as does the selection. Only pending tasks can be updated, split or made
  obsolete. A split needs at least one task. If the spec changed, return at least one change.
- Every pending task needs an expectedResult and a spec reference. A stalled task needs a changed goal,
  expectedResult, gates, metric or dependsOn.

${investigation("dispatcher", provider)}${skills([
      ["ponytail", "keep tasks focused and use existing coverage"],
      ["scope-discipline", "trace every task to the spec or an explicit human clarification"],
    ], provider)}`;

    // A cancelled run may have left a complete but stale answer in this worktree.
    yield* step(`planner-${cycle}-prepare`, { returns: Schema.Null }, io(async () => {
      await rm(file, { force: true });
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
          const pending = new Set(backlog.tasks.filter(t => t.status === "pending").map(t => t.id));
          const answer = incremental && raw.delta === true ? {
            ...backlog.plan, assignments: backlog.plan!.assignments.filter(a => pending.has(a.id)),
            guide: null, acceptance: null, ...raw,
          } : raw;
          const applied = applyPlan(backlog, answer, specDigest, cycle, v5 && !(incremental && raw.delta && !raw.assignments));
          if (!("error" in applied)) {
            if (incremental && raw.delta === true) {
              for (const old of backlog.acceptance ?? []) {
                if (!applied.backlog.acceptance?.some(g => g.id === old.id && g.command === old.command &&
                    g.cwd === old.cwd && g.timeoutMs === old.timeoutMs)) {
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
      if (!("error" in answer)) return answer;
      rejection = answer.error;
    }
    return { error: `Planner answer rejected: ${rejection.slice(0, 2000)}` };
  });
}
