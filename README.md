# Patrol

Patrol orchestrates software development workflows: `card -> harness turn -> delivery/review/PR` with human merge.

Patrol works standalone. Three optional extensions can be added when needed:

- **omnipatrol** — isolated execution runtime;
- **tracepatrol** — operational telemetry and event query;
- **contextpatrol** — deterministic, bounded repository context.

## Status

**Wave 2 (branch and evidence).** The repository provides the `patrol run` command with a deterministic fake
executor, the `result/1` parser and schema, a disposable patch, a local receipt, file-based run state, controlled
cancellation, reconciliation after a hard kill, and a local branch with its evidence file for completed runs only.
No paid model, database, remote branch, pull request, or extension is used.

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

A completed run leaves the fixture checkout untouched and prints the paths of the disposable `change.patch` and
`receipt.json`, together with the local branch and evidence file it created. Interrupted and failed runs leave no
local branch or evidence file. Run state lives under the repository's Git metadata, so invoking the same card again
reopens the same run instead of creating a second effect. Sending SIGTERM to a running controller cancels it; a later
invocation of the same card reconciles a hard-killed run into the `interrupted` state with a cause when the child PID
was recorded. If the controller died after the spawn but before recording the child PID, reopening refuses with a
state error and preserves the run state. A different card in the same repository has its own run key and can still
run.

## Documentation

- [AGENTS.md](AGENTS.md) — workflow, review rules, and scope limits
- [ARCHITECTURE.md](ARCHITECTURE.md) — implemented layout, run lifecycle, state, and effects
- [SECURITY.md](SECURITY.md) — trust boundary and secret handling

## License

MIT.
