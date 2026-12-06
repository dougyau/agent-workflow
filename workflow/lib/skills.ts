// Skills an agent loads by name when it has them. Ponytail is a plugin: Claude names its skills
// `ponytail:<skill>` and Codex `$ponytail:<skill>`. Its session hook may already have loaded
// `ponytail` (Claude does; Codex only once its hooks are trusted).
const HOW: Record<Skill, string> = {
  ponytail:
    "ponytail at level full (`ponytail:ponytail` in Claude, `$ponytail:ponytail` in Codex), unless your context already says PONYTAIL MODE ACTIVE",
  "ponytail-review": "ponytail-review (`ponytail:ponytail-review` in Claude, `$ponytail:ponytail-review` in Codex)",
  "verify-behavior": "verify-behavior",
  "scope-discipline": "scope-discipline",
};

export type Skill = "ponytail" | "ponytail-review" | "verify-behavior" | "scope-discipline";

/** A brief's skills section: each skill with what it is for in this role. */
export const skills = (uses: ReadonlyArray<readonly [Skill, string]>) => `\
## Skills

Load these skills if you have them, and apply them within this brief. They never widen the task,
drop a gate, or change what you return:
${uses.map(([skill, use]) => `- ${HOW[skill]}: ${use}`).join("\n")}

`;
