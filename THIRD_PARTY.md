# Third-party skills

The skills listed here were copied from Pitako (`~/repos/pitako`, commit `285b0d0`).
Pitako vendored them from the upstream projects below. The `practical/`,
`principles/` and `language/` groups were flattened into `skills/<name>/`, and
relative links between skills were rewritten to match.

| Project | Revision | License | Skills |
| --- | --- | --- | --- |
| [Matt Pocock skills](https://github.com/mattpocock/skills) | `5beb35b040e3de97e54fa9e386d7e42d15c295c2` | MIT, Copyright (c) 2026 Matt Pocock | `grilling` |
| [BeautifulRust](https://github.com/morganlinton/BeautifulRust) | `40db61c6fee84bd121cf288755f0e2f22a50e995` | MIT, Copyright (c) 2026 Morgan Linton | `rust-best-practices`, `rust-review`, `rust-port` |
| [Caveman](https://github.com/JuliusBrussee/caveman) | `ae26f3a4775574bd49dc8bdb61c0287bbc3cd268` | MIT | `caveman`, `investigate-first` |
| [pstack](https://github.com/cursor/plugins/tree/main/pstack) (Lauren Tan) | plugin `6ed0f7a9504f577d7529064103cecce9be7dfc5e` | MIT | `architecture-design`, `blast-radius`, `create-verification-skill`, `gates`, `how`, `maintain-verification-skill`, `reflect`, `scope-discipline`, `technical-writing`, `unslop`, `verify-behavior`, `why`, `principle-*`, `typescript-best-practices` |

`council` comes from [tstack](https://github.com/t3dotgg/tstack/tree/main/skills/council)
(commit `1a1d7b076a63`, MIT, Copyright (c) 2026 Theo Browne), changed from three
providers to two, with a note that two members agreeing is not proof. The
`review` workflow (`workflow/lib/council-core.ts`) adapts its reviewer rules.

`verify-behavior` adapts three retired pstack skills into one contract.
`remove-ai-slops` is Pitako's own.

License texts are in [`licenses/`](licenses/).
