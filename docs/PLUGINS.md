# Plugins

This repository ships four independent Agent Plugins packages under `plugins/`, one per Patrol orchestration
persona: `patrol-orchestrator`, `patrol-developer`, `patrol-reviewer` and `patrol-consultant`. A plugin packages a
**persona** (an agent Markdown descriptor in a client extension) together with the **cohesive theme skills** that
persona declares and uses. A skill is a reusable theme, not a copy of the persona.

## Layout

```text
plugins/
├── patrol-orchestrator/
│   ├── plugin.json
│   ├── org.patrolworks.patrol/agents/orchestrator.md
│   └── skills/
│       ├── orchestration-decisions/SKILL.md
│       ├── parallelism-and-rotation/SKILL.md
│       ├── paid-call-safety/SKILL.md
│       └── docs-and-handoff/SKILL.md
├── patrol-developer/
│   ├── plugin.json
│   ├── org.patrolworks.patrol/agents/developer.md
│   └── skills/
│       ├── card-execution/SKILL.md
│       ├── negative-proof/SKILL.md
│       ├── pr-reporting/SKILL.md
│       └── test-boundaries/SKILL.md
├── patrol-reviewer/
│   ├── plugin.json
│   ├── org.patrolworks.patrol/agents/reviewer.md
│   └── skills/
│       ├── pr-review/SKILL.md
│       ├── mutation-audit/SKILL.md
│       └── docs-and-test-audit/SKILL.md
└── patrol-consultant/
    ├── plugin.json
    ├── org.patrolworks.patrol/agents/consultant.md
    └── skills/
        ├── wave-revalidation/SKILL.md
        └── business-scope-validation/SKILL.md
```

Each plugin is standalone: no wrapper plugin, no nested skills, no MCP server (`mcp.json` absent), no scripts and
no README inside a plugin. Each `plugin.json` is the closed Agent Plugins 1.0.0 manifest with the exact 1.0.0
`$schema` URL, `name` equal to its directory, `version: 2.5.0`, a persona-specific description,
`author: {"name": "Patrol Works"}`, `license: MIT`, and keywords.

## Skills are themes, personas are agents

The portable component is Agent Skills: immediate child directories of a plugin's `skills/`, each with a regular
`SKILL.md` file containing YAML frontmatter (`name`, `description`, `metadata`) and a non-empty Markdown body. The
skill `name` equals its directory (a theme such as `negative-proof` or `paid-call-safety`; never a persona name)
and follows the lowercase/digit/hyphen Agent Skills rule. `metadata` is a string-to-string map with
`project: patrol`, `theme: <theme>`, and `version: "2.5"` (the package version tracks the planning-side persona
rules v2.5 and its changelog/calibration history). The skill body carries the procedure/checklist for that theme.

Agent Plugins 1.0.0 (and the 1.1.0 draft) does not define `agents/` as a portable component: portable
components are skills and MCP (and hooks in the draft). The persona descriptors therefore live in a
reverse-domain client extension, `org.patrolworks.patrol/agents/<role>.md`, inside each plugin; the
`org.patrolworks.patrol` namespace is provisional until a Patrol domain is confirmed. Each descriptor is a
concise Markdown file with frontmatter (`name`, `description`, `skills`) whose `skills` list declares every theme
of its plugin; the body carries the persona identity, posture and checklist while the complete rules live in the
theme skills. Portable clients ignore the extension and load the skills directly.

The theme bodies and agent bodies cover the complete v2.5 rules of the four personas; a persona is composed from
its agent plus its declared skills.

## Testing different personas in the flow

Because a persona is an agent descriptor plus a set of theme skills, the flow can swap or test personas without
duplicating rules:

- A **generic** persona uses the base set of theme skills for its role (for example the four developer themes or
  the three reviewer themes).
- A **specialist** persona uses a subset or extra combination: a future `developer-risk` or `reviewer-risk` agent
  can declare the same base themes plus extra risk themes, in the same plugin or a new plugin, and the client
  resolves only skills that exist in the plugin.
- New personas are added by writing/swapping the agent Markdown and choosing its `skills` list; new reusable
  themes are added as `skills/<theme>/SKILL.md` and referenced by the agent(s) that use them. A skill must never
  be named after a persona.

## Future Patrol client

The Patrol client loader is planned for later waves (persona registry/digest around Wave 9 and the
extension-ready/MCP work around Wave 13); it is not implemented here. The intended flow is:

1. Discover plugin directories directly under `plugins/` (exactly `patrol-orchestrator`, `patrol-developer`,
   `patrol-reviewer`, `patrol-consultant` in this repository), without following symlinks or paths escaping a
   plugin root.
2. For each plugin, read `plugin.json` and validate the closed manifest (schema URL, `name` equal to the directory,
   version, description, author, license, keywords), rejecting unknown fields or invalid values.
3. Discover skills non-recursively from immediate `skills/<name>/SKILL.md` regular files, parse the Agent Skills
   frontmatter, verify the theme metadata, and compute a content digest for the persona registry.
4. Optionally read the client extension `org.patrolworks.patrol/agents/*.md` when selecting a persona; resolve
   each skill referenced by the agent against that plugin's discovered themes and expose the selected skill
   bodies to the turn runner.
5. Keep MCP servers (`mcp.json`) and hooks out of these packages until a later wave needs them.

The two specifications are [Agent Plugins](https://agent-plugins.org/specification) and
[Agent Skills](https://agentskills.io/specification).

## Validation

`test/plugins/personas-plugin.test.ts` validates all four plugins in `bun run check` without adding
dependencies: the exact plugin directories under `plugins/`, closed and typed manifests with `name` equal to the
directory, immediate discovery of exactly the expected theme skills, Agent Skills frontmatter (theme name equals
its directory, description bounds, string metadata `project`/`theme`/`version`, non-empty body), client extension
agents whose `skills` list references existing themes and covers every theme of the plugin, no skill named after a
persona, and no symlinks, path escapes or README inside the plugins. `test/docs-layout.test.ts` keeps the
repository root limited to `README.md` and `AGENTS.md`, includes this document in `docs/`, and rejects relative
links escaping the repository.
