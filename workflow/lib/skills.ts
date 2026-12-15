// Only explicitly enabled, known providers receive specialized prompts.
const order = {
  reviewer: {
    codex: "Test a likely counterexample against the brief.",
    claudeAgent: "Link obligations and exclusions to evidence.",
    antigravity: "Check a concrete scenario against the requirements and available evidence.",
  },
  synthesis: {
    codex: "Check claims against cited evidence.",
    claudeAgent: "Group claims by requirement.",
    antigravity: "Check disputed claims against the source.",
  },
  dispatcher: {
    codex: "Check dependencies and readiness.",
    claudeAgent: "Reconcile the spec, notes and backlog.",
    antigravity: "Match uncovered requirements to existing tasks first.",
  },
  worker: {
    codex: "Identify an observable check and reuse existing coverage.",
    claudeAgent: "Locate the task within the spec and its exclusions.",
    antigravity: "Trace the current behavior before choosing the smallest change.",
  },
  compliance: {
    codex: "Map clauses to evidence.",
    claudeAgent: "Start with the exclusions.",
    antigravity: "Check each obligation against the actual output.",
  },
};

function known(id?: string) {
  return id === "codex" || id === "claudeAgent" || id === "antigravity";
}

export function investigation(role: keyof typeof order, id?: string) {
  return known(id) ? order[role][id] + "\n\n" : "";
}

export type Skill = "ponytail" | "ponytail-review" | "verify-behavior" | "scope-discipline";

function name(skill: Skill, id?: string) {
  if (skill !== "ponytail" && skill !== "ponytail-review") return skill;
  const claude = `\`ponytail:${skill}\``;
  const codex = `\`$ponytail:${skill}\``;
  const syntax = id === "codex" ? codex : id === "claudeAgent" ? claude : `${claude} in Claude, ${codex} in Codex`;
  const suffix = id === "antigravity" ? "" : ` (${syntax})`;
  return skill === "ponytail"
    ? `ponytail at level full${suffix}, unless your context already says PONYTAIL MODE ACTIVE`
    : skill + suffix;
}

export function skills(uses: ReadonlyArray<readonly [Skill, string]>, id?: string) {
  const instructions = known(id)
    ? "Load available skills unless already active here at the requested mode and level. Apply them"
    : "Load these skills if you have them, and apply them";
  return `\
## Skills

${instructions} within this brief. They never widen the task,
drop a gate, or change what you return:
${uses.map(([skill, use]) => `- ${name(skill, id)}: ${use}`).join("\n")}

`;
}
