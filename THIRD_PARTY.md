# Third-party skills

The skills listed here were copied from Pitako (`~/repos/pitako`, commit `285b0d0`).
Pitako vendored them from the upstream projects below. The `practical/`,
`principles/` and `language/` groups were flattened into `skills/<name>/`, and
relative links between skills were rewritten to match.

| Project | Revision | License | Skills |
| --- | --- | --- | --- |
| [Matt Pocock skills](https://github.com/mattpocock/skills) | `f72828b` (updated from upstream, Dec 2026) | MIT, Copyright (c) 2026 Matt Pocock | `grilling` |
| [BeautifulRust](https://github.com/morganlinton/BeautifulRust) | `40db61c6fee84bd121cf288755f0e2f22a50e995` | MIT, Copyright (c) 2026 Morgan Linton | `rust-best-practices`, `rust-review`, `rust-port` |
| [Caveman](https://github.com/JuliusBrussee/caveman) | `c1b12c1` (updated from upstream, Dec 2026) | MIT | `investigate-first` |
| [pstack](https://github.com/cursor/plugins/tree/main/pstack) (Lauren Tan) | `ab87fbc2134c` (updated from upstream, Dec 2026) | MIT | `architecture-design` (pstack's `architect`), `blast-radius`, `create-verification-skill`, `how`, `maintain-verification-skill`, `reflect`, `technical-writing`, `unslop`, `typescript-best-practices`, `why`, the 20 `principle-*` |
| pstack, through Pitako | plugin `6ed0f7a9504f577d7529064103cecce9be7dfc5e` | MIT | `scope-discipline`, `verify-behavior` |

`council` comes from [tstack](https://github.com/t3dotgg/tstack/tree/main/skills/council)
(MIT, Copyright (c) 2026 Theo Browne). Adapted from `1a1d7b076a63` with
selected round and reporting guidance from [`b4260d8`](https://github.com/t3dotgg/tstack/commit/b4260d887cf22bd26617cdf86847138577d46414).
Local rules pin four default providers, require evidence for deductions and require
10/10 from each reviewer across four dimensions. The
`review` workflow (`workflow/lib/council-core.ts`) adapts its reviewer rules.

`verify-behavior` adapts three retired pstack skills into one contract.
`remove-ai-slops`, `gates` and `pre-pr` are Pitako's own; `pre-pr` was rewritten
for Claude and Codex, with the `council` skill as its independent review.

Changes to the skills updated from pstack: `disable-model-invocation` is removed
so agents can load them (except `gates`, which only the user starts); `how`
starts its read-only explorer with Claude's or Codex's own subagent tool and
uses CodeGraph when the repository has an index; `blast-radius` asks the
`council` skill where pstack runs `arena`, and `architecture-design` points to
the `architecture` skill for the same; `reflect` edits a symlinked skill at its
source and never a plugin's copy; the verification skills write to the
project's own skill folder instead of `.cursor/skills/`; `unslop` keeps Pitako's
scope (prose, not code reasoning).

License texts are in [`licenses/`](licenses/).
