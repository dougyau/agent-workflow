---
name: lean-implementation
description: "Use when implementing features, fixing bugs, or choosing regression tests directly or as a worker. Keep changes simple and permanent tests proportional to real risks."
---

# Lean implementation

Choose the simplest change that fully meets the request and preserves required
guarantees. Compare the state, coupling, failure modes and verification each
solution adds. A smaller diff can cost more to maintain. Prefer a point that
already knows the relevant facts over reconstructing them from side effects.
Prefer a shared boundary when it prevents gaps in coverage or keeps a
critical rule consistent across callers.

Follow local patterns. Add an abstraction, option or fallback only
when a current caller, requirement or concrete failure needs it. Fix the cause
of a bug across affected paths without generalizing for hypothetical uses.

Before adding or retaining a test in the change, name a realistic product
failure it would expose while the other tests stay green. Trace how the
production code would produce the wrong result and which assertion would fail.
Skip checks that only echo a mock, freeze a constant or retest a framework
default. For example, test whether redirected output wrongly opens the TUI,
not every line of generated help unless that output is a product contract.

Reuse or extend the closest behavioral test. Keep the smallest set that catches
distinct failures. If the value is unclear, check temporarily and leave the
case out of the suite. Remove redundant cases within scope and leave unrelated
tests alone.

Honor explicit test requirements and project gates. A rare but credible risk
such as data loss, a security breach or irreversible corruption can justify
dedicated coverage. Never remove existing coverage just to shrink the diff.

Stop once the requested behavior is demonstrated, required checks are satisfied
and material risks are addressed. Report any verification limits honestly.
