# Patrol

Patrol orchestrates software development workflows: `card -> harness turn -> delivery/review/PR` with human merge.

Patrol works standalone. Three optional extensions can be added when needed:

- **omnipatrol** — isolated execution runtime;
- **tracepatrol** — operational telemetry and event query;
- **contextpatrol** — deterministic, bounded repository context.

## Status

**Phase P1 (deterministic run).** The repository provides the `patrol run` command with a deterministic fake executor,
the `result/1` parser and schema, a disposable patch, and a local receipt. No paid model, database, remote branch, or
pull request is used.

## Usage

Requires [Bun](https://bun.sh).

```sh
bun install
bun run check
bun run patrol -- run --repo <fixture> --card <card.md>
```

The card is Markdown with front matter naming the base commit and the allowed paths, followed by the brief:

```markdown
---
base: <40-character commit SHA>
allow:
  - patrol-note.md
---
Add a deterministic note.
```

A valid run leaves the fixture checkout untouched and prints the paths of the disposable `change.patch` and
`receipt.json`.

## Documentation

- [AGENTS.md](AGENTS.md) — workflow, review rules, and scope limits
- [SECURITY.md](SECURITY.md) — trust boundary and secret handling

## License

MIT.
