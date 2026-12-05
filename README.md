# agent-workflow

Pitako's workflows and skills, moved to plain T3 Code with Claude and Codex (no Pi).

The repo has two parts. What decides where something goes is who drives it.

## `workflow/`: code drives

Workflows that T3's engine runs (`effect/workflow`): the ralph loop, review,
architecture, pre-PR. T3 loads `.ts` files from `~/.t3/workflows/`, or from the
folder named by `T3CODE_WORKFLOWS`. Point that variable at `workflow/`.
Subfolders are not loaded as workflows, but workflows can import from them, so
shared helpers (gates, git, skill loading) live in `workflow/lib/`.

## `skills/`: the conversation drives

Skills an agent reads inside a thread. The layout is flat, one level deep
(`skills/<name>/SKILL.md`), because that is how Claude Code and Codex find
skills. Install them with symlinks:

```sh
scripts/install-skills.sh                    # ~/.claude/skills and ~/.codex/skills
scripts/install-skills.sh ~/some/other/dir   # other targets
```

Workflows that need a skill's text in a brief (for example a reviewer that
applies `verify-behavior`) read it from `skills/` instead of copying it.

### Pending

- Several skills still mention Pitako, CodeGraph or LSP (`how`, `blast-radius`,
  `why`, `verify-behavior` and the `## Pitako` section in each `principle-*`).
  They need to be adapted to the MCP tools available in Claude or Codex.
- `plan` was not copied: it depends on pi-subagents and has to be rewritten so
  it starts the `architecture` workflow.

Attribution for third-party skills: [THIRD_PARTY.md](THIRD_PARTY.md).
