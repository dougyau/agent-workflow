---
name: lean-implementation
description: "Use when implementing features, fixing bugs, or choosing regression tests directly or as a worker. Keep changes simple and permanent tests proportional to real risks."
---

# Lean implementation

Choose the simplest change that fully meets the request and preserves existing
guarantees. Follow local patterns. Add an abstraction, option or fallback only
when a current caller, requirement or concrete failure needs it. Fix the cause
of a bug across affected paths without generalizing for hypothetical uses.

Before adding a permanent test, identify what could break while existing checks
still pass. Reuse or extend the closest behavioral test. Keep a representative
case for each distinct risk worth protecting. Check variations temporarily
when they exercise the same behavior. For example, if several malformed dates
reach the same error path, one case showing the correct row is usually enough.

Honor explicit test requirements and project gates. A rare but credible risk
such as data loss, a security breach or irreversible corruption can justify
dedicated coverage. Never remove existing coverage just to shrink the diff.

Stop once the requested behavior is demonstrated, required checks are satisfied
and material risks are addressed. Report any verification limits honestly.
