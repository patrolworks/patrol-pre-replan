# Patrol

Patrol orchestrates software development workflows: `card -> harness turn -> delivery/review/PR` with human merge.

Patrol works standalone. Three optional extensions can be added when needed:

- **omnipatrol** — isolated execution runtime;
- **tracepatrol** — operational telemetry and event query;
- **contextpatrol** — deterministic, bounded repository context.

## Status

**Wave 4 (harness preflight).** The repository provides the `patrol run` command with a deterministic fake executor,
the `result/1` parser and schema, a disposable patch, a local receipt, file-based run state, controlled cancellation,
reconciliation after a hard kill, a local branch with its evidence file for completed runs only, and `patrol forge`,
which publishes a completed run into an explicit local bare repository. It also includes the versioned review prompt
and canonical `result/1` example checked by an offline preflight, plus an external-executor adapter boundary with an
in-memory stub transport. The deterministic fake remains the default and only executor in `patrol run` and CI. No
real harness call, paid model, database, remote, credential, push, pull request or extension is used.

## Usage

Requires [Bun](https://bun.sh).

```sh
bun install
bun run check
bun run patrol -- run --repo <fixture> --card <card.md>
bun run patrol -- forge --repo <fixture> --run <run-key> --bare <destination.git>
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
local branch or evidence file. Run state and the private turn root live under the repository's Git metadata, so
invoking the same card again reopens the same run instead of creating a second effect. Sending SIGTERM to a running
controller cancels it. A later invocation of the same card reconciles a hard-killed run into the `interrupted` state
with a cause when the child PID was recorded, and also reconciles a run still in the `prepared` window before its
turn directory path is persisted, using the stable turn root to remove only that run's owned turn directory. If the
controller died after the spawn but before recording the child PID, reopening refuses with a state error and
preserves the run state. A run also reopens as `interrupted` when it left positive evidence that no child can exist
yet: a create-only turn proof plus a write-ahead phase marker published before the worktree command, immediately
before the spawn, and after the worktree command returned. A phase that says the worktree command may be in flight,
or that the spawn was attempted, makes the reopening refuse and preserve everything, as does a run without that
evidence. A different card in the same repository has its own run key and can still run.

`patrol forge` publishes one completed run into a local bare repository, offline and without a credential: it reads
the run state, the receipt and `evidence/1`, checks that the patch hash matches both and that the recorded commit is
the commit that applies that patch over the base, and only then creates `refs/heads/patrol/<run-key>` in the bare
repository, pointing at that commit. The ref is created once: repeating the command for the same commit reports
`reused: true` and changes nothing. A run that is not completed, a missing or invalid receipt or evidence, a patch or
commit that diverges, a destination that is missing or not bare, and a branch that already exists at another commit
are all refused with a reason before the destination is touched.

## Documentation

- [AGENTS.md](AGENTS.md) — workflow, review rules, and scope limits
- [ARCHITECTURE.md](ARCHITECTURE.md) — implemented layout, run lifecycle, state, and effects
- [SECURITY.md](SECURITY.md) — trust boundary and secret handling

## License

MIT.
