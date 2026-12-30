---
name: architecture
description: Settle a design decision before code. This thread anchors the problem, scouts the facts with read-only subagents, grills the user, writes a decision file, then starts the T3 Code workflow `architecture`, where Opus and Astra each plan, attack each other's plan, and Astra judges into one plan. Use when the user says 'architecture', asks for an architecture consultation, or wants a design decided before planning or implementing. The `plan` skill uses it.
---

# Architecture

This thread does the parts that need the user: the scope anchor, the facts, the
grilling and the decision file. The T3 Code workflow `architecture` does the
deliberation: two architects from different providers each write a plan, attack
each other's plan, and a strict judge checks every attack against the code and
writes one plan. Then both attack that plan until the judge accepts no blocker or
major attack, at most 5 rounds. The result is a memo.

Research and design do not authorize implementation. Change no product files.
The only files you write are the decision file and, when asked, the spec of the
`plan` skill.

## 1. Anchor the scope

Before anything else, write down:

- the problem as the user reported it (the symptom, quoted or referenced),
- its known or suspected cause,
- the minimal fix that would resolve it (areas or files).

Everything later is measured against this anchor. Anything beyond the minimal
fix is an expansion, and only the user adds expansions.

## 2. Scout the facts

Facts are your job, never the user's. Send read-only subagents in parallel, with
your native tool (Claude: `Agent`, type `Explore`; Codex: `spawn_agent`):

- **local**: the code, tests, configuration and history the decision touches.
  If the repository has a `.codegraph/` folder, tell it to use CodeGraph
  (`codegraph_explore`, or `codegraph explore "<query>"` in the shell) before grep.
- **researcher**: external contracts (library and API versions, documentation,
  standards), only when the decision depends on them.

Brief each one with the anchor, the questions it must answer, and the rule that
it changes nothing and cites every fact (`path:line`, command output, URL). A
missing fact blocks only the decisions that depend on it.

## 3. Grill the user

Follow the [grilling procedure](../grilling/SKILL.md): ask the whole frontier
each round, numbered, each question with your recommended answer, worded so
"yes" accepts it. Wait for the answers before the next round. Also:

- Never ask the user for a fact a scout can find.
- Mark a question that adds scope beyond the minimal fix `➕ Expansion`, with
  its cost (areas, surfaces, acceptance criteria it adds), and recommend the
  minimal option unless the user already asked for it. A blanket "yes to all"
  does not accept an expansion whose recommendation is not the minimal option:
  ask for it by number.
- Repository rules (AGENTS.md, CLAUDE.md) shape how the work is done; they do
  not create requirements.

Stop when the frontier is empty or the remaining questions need the
architects' plans to be answered. Those go in the decision file as open
questions.

## 4. Write the decision file

Choose an id: letters, digits, `-` and `_`, up to 64 characters, naming the
decision. Write `<checkout>/.architecture/<id>.md`, where `<checkout>` is the
folder this thread works in. Git does not track `.architecture/`; the workflow
adds it to `.git/info/exclude`. Sections:

- **Anchor**: the problem, cause and minimal fix from step 1.
- **Decision**: what the architects must decide, in one paragraph.
- **Facts**: what the scouts found, each with its source.
- **Human decisions**: each with the user's words quoted. These are settled; the
  architects do not reopen them.
- **Obligations**: what the plan must satisfy, each with its origin: `human`,
  `agent-accepted` (the user said yes to your recommendation), `repo` (a rule in
  the repository) or `derived` (follows from another obligation; name it).
- **Constraints** and **Non-goals**.
- **Open questions**: what the architects should propose and the judge may
  bring back to the user.

The architects read only this file and the code, so it must stand alone.

## 5. Start the workflow

The repository must be a T3 project: `t3 project add <repo>`. An "already
exists" error is fine.

```sh
t3 workflow start architecture --key <id>-<n> --input '<json>'
```

| Field | Required | Meaning |
| --- | --- | --- |
| `repo` | yes | Absolute path of the repository's main checkout (the T3 project, the first entry of `git worktree list`). |
| `decision` | yes | Absolute path of the decision file. Its name without `.md` is the id. |
| `checkout` | no | The folder the architects read, when it is not `repo`: this thread's worktree. |
| `thread` | no | This thread's id, from `$T3CODE_THREAD_ID`. Questions come here as chat and the memo is announced here. Without it, questions go to **Needs you**. |
| `previous` | no | The memo of an earlier consultation that this one continues. |
| `maxRounds` | no | Rounds of attacks on the final plan. Default and maximum 5. |
| `authors`, `judge` | no | Models for this run only, as `{ "instanceId", "model", "options": [{ "id", "value" }] }`. |

Always pass `thread` when `$T3CODE_THREAD_ID` is set. Starting again with the
same key returns the same run; use a new `n` for a new consultation of the same
decision. Models normally come from `models.json` next to the installed
workflow (`readlink -f ~/.t3/workflows/architecture.ts`): authors Claude Opus 5.6
and GPT-6.3 Astra, judge GPT-6.3 Astra.

Report the run id and end your turn. Tell the user not to edit or commit in
`<checkout>` while the run works: any change stops it. The run takes from tens
of minutes to hours. Do not poll it. The user can follow each agent's thread on the Workflows
page (command palette: **Open workflows**).

## 6. Questions from the run

When the judge needs the user, the run sends this thread a message with the
questions. Ask them in the grilling format, with the expansion rules above,
then end your turn **without** calling `t3_submit_output`: the run waits for
the user. When the user answers, call `t3_submit_output` once with every
question: `accepted` (they took the recommendation), `answered` (their
decision, in their words) or `deferred` (they left it open). If they answer
only some, ask once about the rest. Never answer for them.

Without `thread`, the questions appear under **Needs you**. If the user answers
here instead, send it for them:

```sh
t3 workflow signal '{"choice":"answer","reason":"<their answer>"}' --run <run> --wait <question name>
```

(`accept` takes the recommendation; `defer` leaves it open.)

## 7. The memo

When the run ends, it sends this thread a message with the result and the path
of `.architecture/<id>/memo.md`. Without `thread`, read it with
`t3 workflow show <run> --json` (`run.result`). The memo has the final plan
first, then each round's attacks with the judge's dispositions, the user's
answers and the open disagreements. Outcome `unresolved` means the judge still
accepted serious attacks after the last round, or an agent did not answer: say
so, and show what is unresolved.

If the consultation is part of the `plan` skill, go on with it. Otherwise give
the user the recommendation, the open questions and the disagreements, briefly.
Include the judge's suggested route and reason. If omitted, suggest direct
`execute` for autonomous work in this thread or `plan` then Ralph when the
user needs a durable workflow with step records.
Keep the choice with the user. A suggestion never starts either route.

A run pauses when a step fails (`t3 workflow show <run>` names it). Fix the
cause, then `t3 workflow resume <run>`. It stops by itself if an architect or
the judge changes the checkout outside `.architecture/`; nothing is reverted.
