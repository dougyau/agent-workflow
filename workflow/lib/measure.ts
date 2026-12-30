// Offline only. Keep journal content and identifiers out of the report.
import type { Backlog } from "./backlog.ts";
import * as Core from "./council-core.ts";

type AgentInfo = { model?: { instanceId?: string }; thread?: { threadId: string } };
type Entry = AgentInfo & { totalTokens?: number; kind: string; name?: string; options?: AgentInfo & { brief?: string }; brief?: string; result?: any };
type Journal = { version: 2 | 3 | 4 | 5 | 6 | 7 | 8; runId: string; entries: Entry[] };

function event(entry?: Entry) {
  const brief = entry?.options?.brief ?? entry?.brief;
  const json = brief?.match(/```json\n(.*)\n```$/)?.[1];
  if (!json) return null;
  try { return JSON.parse(json).event; } catch { return null; }
}

function repeated(first: string[], second: string[]) {
  const counts = new Map<string, number>();
  for (const key of first) counts.set(key, (counts.get(key) ?? 0) + 1);
  let matches = 0;
  for (const key of second) {
    const left = counts.get(key);
    if (left) {
      counts.set(key, left - 1);
      matches++;
    }
  }
  return matches;
}

// Count only hunk bodies. A changed line can itself start with +++ or ---.
function patch(material?: string) {
  if (!material) return null;
  const diff = material.match(/(?:^|\n)(?:```diff\n([\s\S]*?)\n```|Begin patch\n([\s\S]*?)\nEnd patch)(?:\n|$)/);
  if (!diff) {
    if (/^No verified differences between these states\./m.test(material)) return [];
    return /^(The diff is too large to include\.|Diff summary(?: unavailable)? \(patch omitted for size\))/m.test(material) ? "summary" : null;
  }
  const changes: string[] = [];
  let old = "", next = "", minus = 0, plus = 0;
  let awaitingHunk = false;
  for (const line of (diff[1] ?? diff[2]).split("\n")) {
    if (line.startsWith("\\ No newline at end of file")) continue;
    if (minus || plus) {
      if (!/^[ +-]/.test(line)) return null;
      if (line[0] !== "+") minus--;
      if (line[0] !== "-") plus--;
      if (minus < 0 || plus < 0) return null;
      if (line[0] !== " ") changes.push(JSON.stringify([line[0] === "+" ? next : old, line]));
    } else if (awaitingHunk && !line.startsWith("@@")) return null;
    else if (line.startsWith("diff --git ")) old = next = "";
    else if (line.startsWith("--- ")) old = line.slice(4).replace(/^a\//, "").replace(/\t$/, "");
    else if (line.startsWith("+++ ")) {
      next = line.slice(4).replace(/^b\//, "").replace(/\t$/, "");
      awaitingHunk = true;
    } else if (line.startsWith("@@")) {
      awaitingHunk = false;
      const header = line.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
      if (!header || !old || !next) return null;
      minus = Number(header[1] ?? 1);
      plus = Number(header[2] ?? 1);
    } else if (line && !/^(index |(?:new file|new|deleted file|old) mode |(?:dis)?similarity index |(?:rename|copy) (from|to) )/.test(line)) return null;
  }
  return minus || plus || awaitingHunk ? null : changes;
}

function pair(a: ReturnType<typeof patch>, b: ReturnType<typeof patch>) {
  if (a === "summary" || b === "summary") return { kind: "summary" };
  if (!a || !b) return { kind: "nonComparable" };
  if (!b.length) return { kind: "empty" };
  const matches = repeated(a, b);
  return { kind: "comparable", repeated: matches, lines: b.length, share: matches / b.length };
}

function council(steps: Map<string, Entry>, prefix: string) {
  const check = steps.get(prefix + "-check")?.result;
  const config = steps.get("models")?.result?.review;
  const members = Array.from({ length: config?.members?.length ?? 2 }, (_, i) => steps.get(prefix + "-member-" + (i + 1)));
  const bytes = members.map(entry => {
    const brief = entry?.options?.brief ?? entry?.brief;
    return typeof brief === "string" ? Buffer.byteLength(brief) : null;
  });
  const reports = members.map((entry, i) => ({
    member: String(i + 1),
    report: entry?.result?.outcome === "done" ? entry.result.value as Core.MemberReport : null,
  }));
  const checked = typeof check?.mutated === "boolean";
  const delivered = reports.every(r => r.report != null);
  const missing = { checked, delivered, bytes, verdict: null, claims: null };
  if (members.some(m => !m?.result)) return missing;
  const findings = Core.numberFindings(reports);
  const synthesis = steps.get(prefix + "-synthesis")?.result;
  const value = synthesis?.outcome === "done" ? synthesis.value : null;
  const dispositions = findings.length ? value?.dispositions ?? null : [];
  const decision = Core.decide({
    scores: reports.map(({ member, report }) => ({ member, scores: report?.scores ?? null })),
    findings, dispositions, conflict: value?.conflict, threshold: config?.threshold ?? 0, mutated: check?.mutated === true,
  });
  const verdict = !checked || (decision.verdict === "admit" && config?.threshold == null) ? null : decision.verdict;
  const included = new Set(decision.dispositions.filter(d => d.decision === "include").map(d => d.id));
  const claims = delivered && dispositions ? findings.filter(f => included.has(f.id)).map(f => f.claim) : null;
  return { checked, delivered, bytes, verdict, claims };
}

function cycleReport(cycle: number, entries: Entry[], steps: Map<string, Entry>, tasks: Set<string>) {
  const progress = event(steps.get(`progress-${cycle}`));
  const outcome = progress?.kind === "task" ? progress.task : null;
  const applied = steps.get(`apply-${cycle}-retry`) ?? steps.get(`apply-${cycle}`);
  const task = applied?.result?.select ?? outcome?.id ?? steps.get(`review-${cycle}-1-prepare`)?.result?.reference?.task;
  if (task) tasks.add(task);
  const history = (backlog?: Backlog) => backlog?.tasks?.find(t => t.id === task)?.history;
  let prior = history(applied?.result?.backlog);
  let revisions = 0, snapshots = 0, missingHistory = false;
  let closed = steps.has(`halt-${cycle}`);
  let attempt: number | null = null;
  const workers: number[] = [];
  const gateResults: (string | null)[] = [];
  const rounds = [];
  let previousPatch: ReturnType<typeof patch> = null;
  let previousClaims: string[] | null = null;
  let gates: string | null = null;
  for (const { name, result } of entries) {
    const worker = name?.match(/^worker-(\d+)-(\d+)$/);
    if (worker && Number(worker[1]) === cycle) {
      attempt = Number(worker[2]);
      workers.push(attempt);
      gates = null;
      gateResults.push(null);
    }
    if (name === `gates-${cycle}-${attempt}` || name?.startsWith(`regate-${cycle}-`)) {
      gates = !result?.gates ? null : result.mutated || result.gates.some((g: any) => g.status !== "pass")
        ? "failed" : result.ran === false ? "skipped" : "passed";
      if (name?.startsWith("gates-")) gateResults[workers.length - 1] = gates;
    }
    if (name === `end-${cycle}` || name?.startsWith(`commit-${cycle}-`) || name?.startsWith(`settle-${cycle}-`)) {
      if (!result) continue;
      if (!name.startsWith("settle-")) closed = true;
      const current = history(result);
      if (!current || (!prior && !name.startsWith("settle-"))) missingHistory = true;
      if (prior && current) {
        // History is a sliding window. Count only entries appended since the preceding save.
        let overlap = Math.min(prior.length, current.length);
        while (overlap && JSON.stringify(prior.slice(-overlap)) !== JSON.stringify(current.slice(0, overlap))) overlap--;
        if (prior.length && current.length && !overlap) missingHistory = true;
        revisions += current.slice(overlap).filter(h => h.cycle === cycle && h.event === "review-revise").length;
        snapshots++;
      }
      prior = current;
    }
    const match = name?.match(/^review-(\d+)-(\d+)-prepare$/);
    if (!match || Number(match[1]) !== cycle) continue;
    const index = Number(match[2]);
    const prefix = `review-${cycle}-${index}`;
    const review = council(steps, prefix);
    const note = event(steps.get(`progress-${cycle}-review-${index}`));
    const recorded = note?.verdict ?? outcome?.reviews?.[index - 1]?.verdict;
    const verdict = ["incomplete", "revise", "admit", "contested", "conflict"].includes(recorded) ? recorded
      : (steps.has(`review-decide-${cycle}-${index}`) || result?.mutated ? "incomplete" : review.verdict);
    const prev = rounds.at(-1);
    const adjacent = prev && prev.index + 1 === index;
    const kind = index === 1 ? "initial" : !adjacent || !attempt || !prev.attempt ? null
      : prev.verdict === "revise" && attempt > prev.attempt ? "postRepair"
      : prev.verdict === "incomplete" && attempt === prev.attempt ? "technical" : null;
    const changes = patch(result?.material);
    const mode = result?.mode === "incremental" || result?.mode === "full" ? result.mode : null;
    const reason = !result?.reason ? "missing" : fallbackReasons.has(result.reason) ? result.reason : "other";
    rounds.push({
      index, attempt, gates, kind, verdict, checked: review.checked, delivered: review.delivered,
      memberBytes: review.bytes, mode, fallback: kind === "postRepair" && mode === "full" ? reason : null,
      patch: adjacent ? pair(previousPatch, changes) : null,
      repeatedClaims: adjacent && previousClaims && review.claims ? repeated(previousClaims, review.claims) : null,
    });
    previousPatch = changes;
    previousClaims = review.claims;
  }
  const complete = closed || !!outcome;
  const repairs = rounds.filter(r => r.verdict === "revise" && r.attempt && attempt && attempt > r.attempt);
  const known = complete && rounds.every((r, i) => r.index === i + 1 && r.verdict && r.attempt)
    && workers.every((n, i) => n === i + 1);
  return {
    cycle, task: task ? [...tasks].indexOf(task) + 1 : null, rounds, gateResults,
    workers: workers.length || null, reviewRevises: snapshots && closed && !missingHistory ? revisions : null,
    progressAttempts: Number.isInteger(outcome?.attempts) ? outcome.attempts : null,
    progressRepairs: Number.isInteger(outcome?.repairs) ? outcome.repairs : null,
    repairs: known ? repairs.length : null,
    withoutReview: known ? repairs.filter(r => r === rounds.at(-1)).length : null,
  };
}

// System errors from treeDelta may contain private paths.
const fallbackReasons = new Set([
  "Full task review", "Previous capture unavailable", "Incompatible repair reference", "Review scope changed",
  "Cache exclusions changed", "Ignored digest changed", "Previous tree or object unavailable",
  "Cumulative statistics exceed budget", "Cumulative statistics unavailable", "Checkout changed after gates",
  "Checkout changed during preparation", "Capture timed out", "Untracked hash unavailable", "Tree capture unavailable",
  "Ignored digest unavailable", "Incremental member message exceeds budget", "Comparison unavailable",
  "Invalid capture tree", "Comparison artifact exceeds budget", "Inventory exceeds budget", "Delta exceeds budget",
  "Missing or binary delta", "Binary or unexpected patch entry", "Incomplete delta", "Irreversible delta",
  "Tree comparison failed", "Incomplete Git output", "Unsupported Git change",
]);

// Only count final per-step totals supplied by the exporter. Brief bytes cannot establish usage.
function usage(entries: Entry[], byProvider: boolean) {
  const threads = new Map<string, string>();
  const roleOf = (name = "") => {
    if (name.endsWith("-supervisor")) return "supervisor";
    if (name.startsWith("progress-") || name.endsWith("-notice")) return "progress";
    if (name.startsWith("worker-") || name.includes("-worker-") || name.includes("-probe-")) return "worker";
    if (name.startsWith("planner-")) return "planner";
    if (name.startsWith("dispatcher-")) return "dispatcher";
    if (name.endsWith("-visual")) return "visual";
    if (name.endsWith("-compliance")) return "compliance";
    if (name.endsWith("-correctness")) return "correctness";
    if (name.endsWith("-simplicity")) return "simplicity";
    if (name.endsWith("-early")) return "early";
    if (name.endsWith("-synthesis")) return "synthesis";
    if (name.includes("-member-")) return "reviewer";
    return "other";
  };
  const groups = Map.groupBy(entries.filter(e => e.kind === "agent"), e => {
    const role = roleOf(e.name?.replace(/-(retry|fallback)$/, ""));
    if (!byProvider) return role;
    const options = e.options ?? e;
    const provider = options.model?.instanceId ?? threads.get(options.thread?.threadId ?? "") ?? "unknown";
    if (e.result?.thread?.threadId) threads.set(e.result.thread.threadId, provider);
    return role + ":" + provider;
  });
  return Array.from(groups, ([key, steps]) => {
    const [role, ...provider] = key.split(":");
    const known = steps.filter(e => Number.isSafeInteger(e.totalTokens) && e.totalTokens! >= 0);
    const total = known.reduce((sum, e) => sum + e.totalTokens!, 0);
    return { role, ...(byProvider ? { provider: provider.join(":") } : {}), steps: steps.length, known: known.length,
      tokens: known.length === steps.length && Number.isSafeInteger(total) ? total : null };
  });
}

export function measure({ version, runId, entries }: Journal) {
  if (![2, 3, 4, 5, 6, 7, 8].includes(version) || !runId || !Array.isArray(entries)) throw new Error("Expected version, runId and entries");
  const steps = new Map<string, Entry>();
  const ids = new Set<number>();
  for (let entry of entries) {
    if (version >= 6 && entry.result?.ralphOperationFailure) continue;
    if (version >= 6 && entry.name?.match(/-recovery-\d+$/)) entry = { ...entry, name: entry.name.replace(/-recovery-\d+$/, "") };
    if (!entry.name || steps.has(entry.name)) continue;
    steps.set(entry.name, entry);
    const match = entry.name.match(/^review-(\d+)-\d+-prepare$/);
    if (match) ids.add(Number(match[1]));
  }
  const ordered = [...steps.values()];
  const tasks = new Set<string>();
  const cycles = [...ids].map(id => cycleReport(id, ordered, steps, tasks));
  const counts = cycles.flatMap(c => c.repairs === null ? [] : [c.repairs]);
  const reviews = cycles.flatMap(c => c.rounds);
  return {
    ...(version >= 4 ? { batches: {
      committedTasks: ordered.filter(e => /^task-\d+-commit$/.test(e.name!)).reduce((sum, e) =>
        sum + (steps.get(e.name!.replace(/-commit$/, "-integrate"))?.result?.length ?? 1), 0),
      reviewRounds: ordered.filter(e => version === 8 ? /-(early|compliance)$/.test(e.name!) : /^(batch|final)-\d+-\d+-prepare$/.test(e.name!)).length,
      completedRepairs: ordered.filter(e => e.name!.endsWith("-repair-commit")).length,
    } } : {}),
    version, cycles, usage: usage(ordered, version >= 4), coveredCycles: counts.length,
    coverage: {
      prepares: reviews.length, unchecked: reviews.filter(r => !r.checked).length,
      unprovenDelivery: reviews.filter(r => !r.delivered).length,
      missingMemberBytes: reviews.flatMap(r => r.memberBytes).filter(b => b === null).length,
    },
    repairsPerCycle: counts.length ? counts.reduce((a, b) => a + b) / counts.length : null,
    multipleRepairShare: counts.length ? counts.filter(n => n > 1).length / counts.length : null,
  };
}

export function measureJournals(journals: Journal[]) {
  if (new Set(journals.map(j => j.runId)).size !== journals.length) throw new Error("Duplicate run");
  const runs = journals.map(measure);
  const v3 = runs.filter(run => run.version === 3);
  const post = v3.flatMap(run => run.cycles.flatMap(c => c.rounds.filter(r => r.kind === "postRepair")));
  const incremental = post.filter(r => r.mode === "incremental").length;
  const fallback = new Map<string, number>();
  for (const round of post) {
    if (round.fallback) fallback.set(round.fallback, (fallback.get(round.fallback) ?? 0) + 1);
  }
  return {
    runs,
    v3: v3.length ? {
      postRepair: post.length,
      incremental: post.every(r => r.mode) ? incremental : null,
      share: post.length && post.every(r => r.mode) ? incremental / post.length : null,
      fallback: Object.fromEntries(fallback),
    } : null,
  };
}

// Use journal timestamps, never the wall clock of a replaying workflow.
export function probeTiming(steps: { name: string; startedAt: string; endedAt?: string; result?: any }[]) {
  const probes = new Map<string, number>();
  const delays: number[] = [];
  let measured = 0, phases = 0, queueMs = 0, quietWaitMs = 0, executionMs = 0;
  for (const step of steps) {
    const match = step.name.match(/^(.+-probe-\d+-\d+)(?:-phase-\d+)?$/);
    if (!match || !step.endedAt) continue;
    const end = Date.parse(step.endedAt);
    if (Number.isFinite(end)) probes.set(match[1], Math.max(probes.get(match[1]) ?? 0, end));
    phases++;
    let result = step.result;
    if (typeof result === "string") {
      try { result = JSON.parse(result); } catch { continue; } // T3 may truncate a large result.
    }
    const value = result?.value;
    if (!Number.isFinite(value?.ms) || !Number.isFinite(value?.waitMs)) continue;
    measured++;
    queueMs += value.waitMs;
    quietWaitMs += value.quiet?.waitedMs ?? 0;
    executionMs += value.ms;
  }
  for (const step of steps) {
    if (!step.name.endsWith("-resume")) continue;
    const end = probes.get(step.name.slice(0, -7));
    const start = Date.parse(step.startedAt);
    if (end !== undefined && start >= end) delays.push(start - end);
  }
  return { phases, measured, queueMs: measured ? queueMs : null, quietWaitMs: measured ? quietWaitMs : null,
    executionMs: measured ? executionMs : null, resumes: delays.length,
    dispatchMs: delays.reduce((sum, ms) => sum + ms, 0), maxDispatchMs: delays.length ? Math.max(...delays) : null };
}
