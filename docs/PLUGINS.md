# Plugins

This repository ships one Agent Plugins package: `plugins/patrol-personas/`. It packages the Patrol
orchestration personas (orchestrator, developer, reviewer, consultant) in the Agent Plugins 1.0.0 layout so
other Agent Plugins clients can load the portable skills, while the future Patrol client can also read the
provisional agent descriptors.

## Layout

```text
plugins/patrol-personas/
├── plugin.json
├── skills/
│   ├── patrol-orchestrator/SKILL.md
│   ├── patrol-developer/SKILL.md
│   ├── patrol-reviewer/SKILL.md
│   └── patrol-consultant/SKILL.md
└── org.patrolworks.patrol/
    └── agents/{orchestrator,developer,reviewer,consultant}.md
```

`plugin.json` is the closed Agent Plugins 1.0.0 manifest (`name: patrol-personas`, `version: 2.5.0`,
author, MIT license, keywords, and the exact 1.0.0 `$schema` URL). The package carries no MCP servers
(`mcp.json` is absent), no scripts and no README; repository documentation lives under `docs/`.

## Portable skills

The portable component is Agent Skills: immediate child directories of `skills/`, each with a regular
`SKILL.md` file containing YAML frontmatter (`name`, `description`, `metadata`) and a non-empty Markdown body.
The skill `name` equals its directory name and follows the lowercase/digit/hyphen Agent Skills rule.
`metadata` is a string-to-string map with `project: patrol`, the role, and `version: "2.5"` (the package
version tracks the planning-side persona rules v2.5 and its changelog/calibration history).

The four skills are `patrol-orchestrator`, `patrol-developer`, `patrol-reviewer` and `patrol-consultant`.
The skill body carries the complete persona instructions. The specifications are
[Agent Plugins](https://agent-plugins.org/specification) and
[Agent Skills](https://agentskills.io/specification).

## Client extension agents

Agent Plugins 1.0.0 (and the 1.1.0 draft) does not define `agents/` as a portable component: portable
components are skills and MCP (and hooks in the draft). The agent descriptors therefore live in a
reverse-domain client extension, `org.patrolworks.patrol/agents/<role>.md`; the `org.patrolworks.patrol`
namespace is provisional until a Patrol domain is confirmed.

Each descriptor is a thin Markdown file with frontmatter (`name`, `description`, `skills`) whose `skills`
list references only skills present in this package. Portable clients ignore the extension and load the
skills directly; clients that opt into the extension can use the descriptors to pick a persona skill.

## Future Patrol client

The Patrol client loading this package is planned for later waves (persona registry/digest around Wave 9 and
the extension-ready/MCP work around Wave 13); the loader is not implemented here. The intended flow is:

1. Read `plugin.json` from the plugin root, validate the closed manifest (schema URL, name, version,
   description, author, license, keywords), and reject unknown fields or invalid values.
2. Discover skills non-recursively from immediate `skills/<name>/SKILL.md` regular files, reject symlinks or
   paths that resolve outside the plugin root, parse the Agent Skills frontmatter, and compute a content
   digest for the persona registry.
3. Expose the portable skills to the turn runner; optionally read `org.patrolworks.patrol/agents/*.md` when
   the Patrol client extension is enabled, resolving each referenced skill against the discovered skills.
4. Keep MCP servers (`mcp.json`) and hooks out of this package until a later wave needs them.

## Validation

`test/plugins/personas-plugin.test.ts` validates the package in `bun run check` without adding
dependencies: closed manifest fields and types, immediate-skill discovery, Agent Skills frontmatter
(`name` equals directory, description bounds, string metadata, non-empty body), client extension agents
with existing skill references, and no symlinks or paths escaping the plugin root. `test/docs-layout.test.ts`
keeps the repository root limited to `README.md` and `AGENTS.md`, includes this document in `docs/`, and
rejects relative links escaping the repository.
