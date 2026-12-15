# Patrol

Patrol orchestrates software development workflows: `card -> harness turn -> delivery/review/PR` with human merge.

Patrol works standalone. Three optional extensions can be added when needed:

- **omnipatrol** — isolated execution runtime;
- **tracepatrol** — operational telemetry and event query;
- **contextpatrol** — deterministic, bounded repository context.

## Status

**Wave 6 (external safety and operator-attested abandon).** The repository provides the `patrol run` command with a
deterministic fake executor by default, the `result/1` parser and schema, a disposable patch, a local receipt,
file-based run state, controlled cancellation, reconciliation after a hard kill, a local branch with its evidence
file for completed runs only, and `patrol forge`, which publishes a completed run into an explicit local bare
repository. It also includes the versioned review prompt and canonical `result/1` example with an offline
preflight, an opt-in external executor over a loopback-only HTTP transport (local stub in tests) with cooperative
cancellation and durable `executor-responded` results, and `patrol abandon` for an operator-attested release of a
safe-window stuck run. There is no provider or public-network client, paid model call, database, remote forge,
push, pull request or extension; the credential is read from `PATROL_EXTERNAL_API_KEY` into controller memory only.

## Usage

Requires [Bun](https://bun.sh).

```sh
bun install
bun run check
bun run patrol -- run --repo <fixture> --card <card.md>
PATROL_EXTERNAL_API_KEY=<key> bun run patrol -- run --repo <fixture> --card <card.md> \
  --executor external --url http://127.0.0.1:<port>/v1/review --timeout-ms 5000
bun run patrol -- forge --repo <fixture> --run <run-key> --bare <destination.git>
bun run patrol -- abandon [--repo <fixture>] --run <run-key> --attest "<operator attestation>"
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

`--executor external` is an explicit opt-in that replaces the fake child with an in-process HTTP POST to a loopback
URL (`127.0.0.1` or `::1` only, no userinfo/query/fragment, no redirects). It runs the real prompt/example preflight,
publishes the `executor-invoke` phase before the single allowed POST, validates the JSON response with the real
`result/1` parser, atomically records `executor-result.json` and the `executor-responded` phase, and stores the
terminal state `reviewed` with `effect: null` and the validated result. It creates no worktree, fake child, effect,
branch, evidence or receipt; `childPid` stays null. Reopening returns the stored result with zero HTTP calls; a kill
after a valid result was recorded completes to `reviewed` with zero HTTP, while a missing or invalid result keeps
refusing with a state error. SIGINT/SIGTERM during the POST aborts cooperatively, does not retry, cleans the owned
turn resources and leaves the run interrupted with the fixed cause `cancelled while waiting external response`; after
`executor-responded` is published the run still completes to `reviewed`. A timeout (`--timeout-ms`), HTTP error or
invalid result is not retried, and the credential from `PATROL_EXTERNAL_API_KEY` stays in controller memory only: it
is never in argv, URLs, prompt, request body, state, phase, result, error text or logs.

`patrol abandon` is an explicit operator-attested release for a `running` run with no recorded child PID in the
phase-absent or `executor-invoke` window: it requires a non-empty `--attest` text (never printed), refuses while the
controller PID is alive (signal 0 only, no signals or `ps`) or on invalid phase/proof/ownership/result, writes a
create-only `abandoned/1` audit record with the attestation SHA-256 (no raw text or machine path), then removes the
owned turn directory and the whole run directory without persisting `interrupted`. A subsequent `patrol run` is a new
attempt with a fresh nonce and a new POST; a crash between the durable record and cleanup makes the next run refuse
without HTTP until a second attested abandon finishes the removal.

`patrol forge` publishes one completed run into a local bare repository, offline and without a credential: it reads
the run state, the receipt and `evidence/1`, checks that the patch hash matches both and that the recorded commit is
the commit that applies that patch over the base, and only then creates `refs/heads/patrol/<run-key>` in the bare
repository, pointing at that commit. The ref is created once: repeating the command for the same commit reports
`reused: true` and changes nothing. A run that is not completed, a missing or invalid receipt or evidence, a patch or
commit that diverges, a destination that is missing or not bare, and a branch that already exists at another commit
are all refused with a reason before the destination is touched.

## Documentation

- [AGENTS.md](AGENTS.md) — workflow, review rules, and scope limits
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — implemented layout, run lifecycle, state, and effects
- [docs/PLUGINS.md](docs/PLUGINS.md) — Agent Plugins package with the Patrol persona skills
- [docs/SECURITY.md](docs/SECURITY.md) — trust boundary and secret handling

## License

MIT.
