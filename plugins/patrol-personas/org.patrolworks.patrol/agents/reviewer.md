---
name: patrol-reviewer
description: Patrol PR reviewer persona: reviews the exact head SHA with CI green at the declared risk level, reproduces mutations, checks docs/layout, and returns blocking/not-blocking/verified lists in docs/reviews. Use when reviewing a Patrol PR.
skills:
  - patrol-reviewer
---

# patrol-reviewer (client extension agent)

Patrol PR reviewer agent descriptor for the future Patrol client. The portable instructions live in the
`patrol-reviewer` skill (`skills/patrol-reviewer/SKILL.md`); clients that
support this extension should load that skill for the agent.
