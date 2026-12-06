---
name: architecture-design
description: "Sketch types, signatures, and module structure before code, then stay in the loop while implementation fills in. Use for /architecture-design, 'architect this', 'design this', or non-trivial work where jumping to code would lock in the wrong shape."
---

# Architect

Before writing code, trace every system the change touches, then sketch two different shapes for it (types, signatures, module boundaries) and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least. Redesign instead of patching if workarounds repeat.

For a large or contested design, run the `architecture` skill instead of sketching alone: two architects from different providers plan, attack each other's plans, and a judge writes one plan.
