# Architecture

This document describes the code and state that exist in this repository today.

## Layout

- `packages/core/src/card.ts` parses the card front matter (`base`, `allow`) and brief.
- `packages/core/src/result.ts` and `result.schema.json` define the `result/1` contract and its parser. The parser
  rejects errors with stable codes: `identity`, `schema`, `score`, and `category`.
- `packages/runner/src/branch.ts` builds the deterministic commit that applies a run patch, creates the local branch
  create-only, and reads and writes the `evidence/1` file.
- `packages/runner/src/errors.ts` defines `RunnerError`, the runner error type carrying a stable code.
- `packages/runner/src/fake-child.ts` and `packages/runner/src/fake.ts` are the deterministic fake executor. The
  fixture file `.patrol/fake.json` may override the target path, file content, and result fields, and may set
  deterministic timing controls (`delayMs`, `ignoreTerm`, `holdAfterEffectMs`) used by tests.
- `packages/runner/src/run.ts` owns a run: state, disposable workspace, child process, validation, cancellation, and
  reconciliation.
- `packages/runner/src/state.ts` reads and writes the atomic `run/1` state file.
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

Turn directories live in a private root bound to this repository:
`<system temp>/patrol-turn-<hash of the git directory>/<run-key>-<random>`. The run key comes from the card alone, so
two checkouts of the same commit share it; the root and its `owner.json` record are what keep one checkout from ever
discovering, or deleting, another checkout's turn directory. The owner record is verified whenever the root is
reopened, and a root recorded for another repository is refused instead of reused.

`PATROL_BARRIER_DIR` is a test seam that never leaves the directory the test names: the controller publishes
`<name>.ready` at each lifecycle window, waits only when `<name>.hold` exists, resumes on `<name>.go`, and fails the
run when `<name>.fail` appears. Without the variable it is a no-op.

The identity is written as `prepared` before any turn or effect starts. A second invocation of the same card reopens
the same run by that key and never creates a second effect.

## Lifecycle

1. Validate the card and that the repository `HEAD` matches the card base.
2. On a new run, write `prepared` with the identity, create the turn directory under the repository's private
   root, and write `running` with the workspace paths and controller PID. Only then create the disposable Git
   worktree from the base.
3. Start the fake executor as a detached child process in its own process group, record its PID, and wait for it.
4. On success, read and validate `result/1`, stage the workspace change, check every changed path against the card
   allowlist, and compute the patch and receipt. Write the patch and the receipt into a temporary directory, assert
   that no local branch already points at a different commit, and rename the directory to `effect/` once. Clean the
   worktree and temporary files, then write `completed`. Only on the completed path, after `completed` is written,
   create the run's local branch at the deterministic commit that applies the patch over the base and write the
   evidence file. Re-invoking a completed run returns the existing `effect/change.patch`, `effect/receipt.json` and
   `effect/evidence.json` without rewriting them; it recreates a deleted branch create-only, and refuses a branch at
   another commit or a branch without evidence.
5. On controlled cancellation (SIGTERM or SIGINT to the controller), send SIGTERM to the child process group, wait a
   short grace period, and send SIGKILL if the child has not exited. Remove the worktree and temporary files, write
   `interrupted` with the cause, and leave no effect, local branch or evidence.
6. On hard kill of the controller (SIGKILL), cleanup does not run. The next invocation of the same card finds
   `prepared` or `running` with a dead controller and reconciles every resource the run may have acquired before
   recording it. A child is identified by a token derived from the run directory and carried in its environment: the
   process table is only a prefilter, ownership is proven from that token at the moment of the signal, and a process
   that cannot be enumerated or verified stops the recovery with an explicit error instead of writing `interrupted`
   over a live child. The turn directory is found from the recorded path **and** by the run key inside the
   repository's private root, so a directory created before its path reached `state.json` is removed too. A worktree
   entry is removed only when Git has it registered at that exact path; no repository-wide prune runs, so an
   unrelated stale entry stays untouched. Temporary files are removed, any effect already written is preserved,
   `interrupted` is written with the cause, and the run is reported. No local branch or evidence exists for an
   interrupted run. Re-invoking an interrupted run reports the stored state without running the turn again.

A run with a distinct card key can still run in the same repository. Reconciliation only touches turn directories
inside this repository's private root that carry the run's own key, worktree entries registered at those paths, and
processes that prove they carry the run's token, so a neighbouring run or checkout is left alone. A failure raised
inside a lifecycle window (including the test barrier) releases the directory and the child already acquired before
the run is marked `failed`.

## Files and effects

A completed run produces three files in its effect directory: `change.patch` (applicable with `git apply`),
`receipt.json` (schema `receipt/1`) and `evidence.json` (schema `evidence/1`). `change.patch` and `receipt.json` are
written when the effect directory is created; `evidence.json` is written only after the run reaches `completed`. The
receipt contains only constrained metadata: run key, task id, base, candidate, category, score, finding count, and
the patch file name and SHA-256. It does not copy the brief or finding messages, so operator input and turn text
cannot leak into the receipt.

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

The workspace is a disposable Git worktree under a temporary directory and receives no forge credentials. See
[SECURITY.md](SECURITY.md) for the trust boundary and secret rules.

Not present yet: forge integration, pull requests, extensions, parallel runs, API, UI, and paid model calls.
