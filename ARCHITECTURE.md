# Architecture

This document describes the code and state that exist in this repository today.

## Layout

- `packages/core/src/card.ts` parses the card front matter (`base`, `allow`) and brief.
- `packages/core/src/result.ts` and `result.schema.json` define the `result/1` contract and its parser. The parser
  rejects errors with stable codes: `identity`, `schema`, `score`, and `category`.
- `packages/runner/src/run.ts` owns a run: state, disposable workspace, child process, validation, cancellation, and
  reconciliation.
- `packages/runner/src/fake.ts` and `fake-child.ts` are the deterministic fake executor. The fixture file
  `.patrol/fake.json` may override the target path, file content, and result fields, and may set deterministic timing
  controls (`delayMs`, `ignoreTerm`, `holdAfterEffectMs`) used by tests.
- `apps/cli/src/main.ts` is the `patrol` command. It only composes the runner and prints the outcome.

## Command and run identity

`patrol run --repo <fixture> --card <card.md>` runs one card against a repository whose `HEAD` must equal the card
base. The card content (base, allowlist, brief) produces a stable run key. Distinct cards in the same repository get
distinct keys.

The run state lives in the repository's Git metadata, outside the checkout and working tree:

```text
.git/patrol/runs/<run-key>/state.json
.git/patrol/runs/<run-key>/effect/change.patch
.git/patrol/runs/<run-key>/effect/receipt.json
```

`state.json` uses schema `run/1`. It stores the run identity (`key`, task identity, base, card digest), status
(`prepared`, `running`, `completed`, `interrupted`, or `failed`), cause, controller PID, child PID, workspace paths,
and effect metadata. State writes are atomic (temporary file plus rename).

The identity is written as `prepared` before any turn or effect starts. A second invocation of the same card reopens
the same run by that key and never creates a second effect.

## Lifecycle

1. Validate the card and that the repository `HEAD` matches the card base.
2. On a new run, write `prepared` with the identity, create a disposable Git worktree from the base, and write
   `running` with the workspace paths and controller PID.
3. Start the fake executor as a detached child process in its own process group, record its PID, and wait for it.
4. On success, read and validate `result/1`, stage the workspace change, check every changed path against the card
   allowlist, and compute the patch and receipt. Write both into a temporary directory and rename it to `effect/`
   once. Clean the worktree and temporary files, then write `completed`. Re-invoking a completed run returns the
   existing `effect/change.patch` and `effect/receipt.json` without rewriting them.
5. On controlled cancellation (SIGTERM or SIGINT to the controller), send SIGTERM to the child process group, wait a
   short grace period, and send SIGKILL if the child has not exited. Remove the worktree and temporary files, write
   `interrupted` with the cause, and leave no effect.
6. On hard kill of the controller (SIGKILL), cleanup does not run. The next invocation of the same card finds
   `prepared` or `running` with a dead controller, kills any surviving child process group, removes the recorded
   worktree and temporary files, preserves any effect already written, writes `interrupted` with the cause, and
   reports it. Re-invoking an interrupted run reports the stored state without running the turn again.

A run with a distinct card key can still run in the same repository.

## Files and effects

A successful run produces two files in its effect directory: `change.patch` (applicable with `git apply`) and
`receipt.json` (schema `receipt/1`). The receipt contains only constrained metadata: run key, task id, base,
candidate, category, score, finding count, and the patch file name and SHA-256. It does not copy the brief or finding
messages, so operator input and turn text cannot leak into the receipt.

## State storage and boundaries

State is file-based. One controller owns a run key at a time; stale runs are reconciled before any new work for that
key, so no database is needed. SQLite is not present.

The workspace is a disposable Git worktree under a temporary directory and receives no forge credentials. See
[SECURITY.md](SECURITY.md) for the trust boundary and secret rules.

Not present yet: forge integration, pull requests, extensions, parallel runs, API, UI, and paid model calls.
