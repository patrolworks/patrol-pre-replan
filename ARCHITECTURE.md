# Architecture

This document describes the code and state that exist in this repository today.

## Layout

- `packages/core/src/card.ts` parses the card front matter (`base`, `allow`) and brief.
- `packages/core/src/result.ts` and `result.schema.json` define the `result/1` contract and its parser. The parser
  rejects errors with stable codes: `identity`, `schema`, `score`, and `category`.
- `packages/runner/src/barrier.ts` implements the deterministic test barrier, restricted to a private test-owned
  directory with create-only markers; `<point>.fail` fails the window on purpose so rollback is tested where it
  happens.
- `packages/runner/src/child-identity.ts` observes a pid through the kernel (`ps`, and `/proc/<pid>/environ` on Linux)
  and proves that it is this run's child before anything is signalled. Existence comes from a full pid listing, so an
  empty answer for one field is an incomplete inspection and refuses instead of meaning "gone"; argv and environment
  are separated (on BSD by requiring the merged view to start with the argv) and death is confirmed against the
  observed instance.
- `packages/runner/src/branch.ts` builds the deterministic commit that applies a run patch, creates the local branch
  create-only, and reads and writes the `evidence/1` file.
- `packages/runner/src/errors.ts` defines `RunnerError`, the runner error type carrying a stable code.
- `packages/runner/src/fake-child.ts` and `packages/runner/src/fake.ts` are the deterministic fake executor. The
  fixture file `.patrol/fake.json` may override the target path, file content, and result fields, and may set
  deterministic timing controls (`delayMs`, `ignoreTerm`, `holdAfterEffectMs`) used by tests.
- `packages/runner/src/run.ts` owns a run: state, disposable workspace, child process, validation, cancellation, and
  reconciliation.
- `packages/runner/src/state.ts` reads and writes the atomic `run/1` state file.
- `packages/runner/src/turn-root.ts` owns the stable per-repository turn root, publishes atomic owner evidence
  before acquiring resources, and verifies ownership before any cleanup.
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
.git/patrol/runs/<run-key>/effect/evidence.json
```

`state.json` uses schema `run/1`. It stores the run identity (`key`, task identity, base, card digest), status
(`prepared`, `running`, `completed`, `interrupted`, or `failed`), cause, controller PID, child PID, workspace paths,
and effect metadata. State writes are atomic (temporary file plus rename).

The identity is written as `prepared` before any turn or effect starts. A second invocation of the same card reopens
the same run by that key and never creates a second effect.

## Lifecycle

1. Validate the card and that the repository `HEAD` matches the card base.
2. On a new run, write `prepared` with the identity, then acquire the private turn directory
   `<git-dir>/patrol/turns/<run-key>` and publish its `owner.json` (`turn-owner/1`: run key, canonical Git
   directory, and turn root) atomically before acquiring any resource. Write `running` with the workspace paths
   and controller PID, then create a disposable Git worktree from the base at `<turn-dir>/workspace`.
3. Start the fake executor as a detached child process in its own process group with the run token in its
   environment. Before the PID is persisted, publish the child identity atomically (temporary file plus create-only
   link, so a crash leaves either no file or the whole record) in `<run-dir>/child.identity.json` (`child/1`: pid,
   process group, kernel start time, run token, turn file), so the instance is identifiable even if the controller
   dies before writing `childPid`. The record is skipped only when the child object has already delivered its exit,
   in which case there is no live child to identify. Group leadership is required when a signal is sent, not at
   spawn time. Only then persist `childPid` and wait for the child.
4. On success, read and validate `result/1`, stage the workspace change, check every changed path against the card
   allowlist, and compute the patch and receipt. Write the patch and the receipt into a temporary directory, assert
   that no local branch already points at a different commit, and rename the directory to `effect/` once. Clean the
   worktree and temporary files, then write `completed`. Only on the completed path, after `completed` is written,
   create the run's local branch at the deterministic commit that applies the patch over the base and write the
   evidence file. Re-invoking a completed run returns the existing `effect/change.patch`, `effect/receipt.json` and
   `effect/evidence.json` without rewriting them; it recreates a deleted branch create-only, and refuses a branch at
   another commit or a branch without evidence.
5. On controlled cancellation (SIGTERM or SIGINT to the controller), send SIGTERM to the child process group, wait a
   short grace period, and send SIGKILL if the child has not exited. Remove the worktree and turn directory through
   the ownership-verified cleanup and remove temporary files, write `interrupted` with the cause, and leave no
   effect, local branch or evidence.
6. On hard kill of the controller (SIGKILL), cleanup does not run. The next invocation of the same card finds
   `prepared` or `running` with a dead controller. It computes the same stable turn root from the Git directory,
   inventories the root, and verifies the persisted state paths plus the run's owner evidence before touching any
   path; missing or invalid evidence, or a symlinked root, entry or owner, is refused with an explicit `state` error
   and nothing is removed. Surviving children are then identified from their own evidence, never from the listing
   alone: the persisted PID, the PID in the identity record and any process whose argv names this run's turn file are
   candidates, and each one is proven by its argv naming this run, its environment carrying the run token while its
   argv does not, its leading the process group that would be signalled, and — when the record names that pid — its
   process group and kernel start time matching the record. A candidate with no link to this run that proves to be
   another process is left alone. A pid the run links to itself — the persisted `childPid` or the identity record —
   whose evidence contradicts that link, and any candidate whose evidence cannot be read, stops the recovery with an
   explicit `state` error and the run keeps its state, so nothing is reported as recovered while a child may be
   alive. Death is confirmed
   against the observed instance, where a recycled PID shows a different start time. Only then does it remove the
   exact worktree entry at `<turn-dir>/workspace` and the owned turn directory (never a repository-wide prune),
   remove temporary files, preserve any effect already written, write `interrupted` with the cause, and report it.
   No local branch or evidence exists for an interrupted run. Re-invoking an interrupted run reports the stored
   state without running the turn again.

A failure inside a lifecycle window (including the test barrier) rolls back through the child object: a child that
has not exited is proven the same way and killed, its exit and disappearance are confirmed, and only then is the
run written as `failed` with its identifiers cleared. If the stop cannot be proven, the run is left `running` with
its `childPid`, workspace and turn directory intact, and the invocation fails with an explicit `state` error, so a
later invocation can still prove and stop that child instead of losing it.

A run with a distinct card key can still run in the same repository.

## Files and effects

A completed run produces three files in its effect directory: `change.patch` (applicable with `git apply`),
`receipt.json` (schema `receipt/1`) and `evidence.json` (schema `evidence/1`). `change.patch` and `receipt.json` are
written when the effect directory is created; `evidence.json` is written only after the run reaches `completed`. The
receipt contains only constrained metadata: run key, task id, base, candidate, category, score, finding count, and
the patch file name and SHA-256. It does not copy the brief or finding messages, so operator input and turn text
cannot leak into the receipt.

A run publishes `<run-dir>/child.identity.json` (`child/1`: pid, process group, kernel start time, run token and turn
file) as soon as the child starts and before `childPid` reaches the state file, so an inherited instance can be
recognised after a hard kill; it is written atomically and removed with the other temporary run files once no child
of that run survives. The record is deliberately absent when the child had already exited before it could be
observed: a finished turn keeps no identity, and recovery then relies on the process evidence alone. Group leadership
is checked when a signal is about to be sent, never assumed from the spawn.

The evidence file records the run key, the base, the local branch (`patrol/<run-key>`), the commit that branch points
at, and the patch file name and SHA-256. The commit is built with Git plumbing from the base tree and the patch, so
the checkout and its working tree are never touched, and it is deterministic: author and committer dates are pinned to
the base commit's timestamp, which means recreating a deleted branch reproduces the exact same commit instead of
adding another one. Branch creation uses create-only `update-ref`, so a concurrent ref is never overwritten. A branch
that already exists at a different commit is left alone and the run fails with a `branch` error rather than moving
it; an existing branch without its evidence is refused with a `state` error.

## State storage and boundaries

State is file-based. One controller owns a run key at a time; stale runs are reconciled before any new work for that
key, so no database is needed. SQLite is not present.

The workspace is a disposable Git worktree inside the repository's Git metadata at
`<git-dir>/patrol/turns/<run-key>/workspace` and receives no forge credentials. The turn root is stable between
invocations and independent of `TMPDIR`; cleanup trusts only owner evidence verified before removal. See
[SECURITY.md](SECURITY.md) for the trust boundary and secret rules.

Not present yet: forge integration, pull requests, extensions, parallel runs, API, UI, and paid model calls.
