# Architecture

This document describes the code and state that exist in this repository today.

## Layout

- `packages/core/src/card.ts` parses the card front matter (`base`, `allow`) and brief.
- `packages/forge/src/local.ts` publishes one completed run into an explicit local bare repository; `errors.ts` holds
  its stable error codes.
- `packages/harness/prompts/review-turn.v1.md` is the versioned review prompt (`review-turn/1`) and
  `packages/harness/examples/result-review.v1.json` is the canonical `result/1` example with located findings.
- `packages/harness/src/errors.ts` defines `HarnessError` with stable codes (`prompt`, `placeholder`, `example`,
  `executor`, `limit`, `url`).
- `packages/harness/src/prompt.ts` renders the prompt template, checks required slots and unresolved placeholders, and
  loads the versioned prompt and example files.
- `packages/harness/src/preflight.ts` runs the offline preflight of the real prompt and example through the real
  `result/1` parser.
- `packages/harness/src/executor.ts` defines the `TurnExecutor` contract, the external executor adapter with an
  injected transport, the deterministic in-memory stub transport, and the executor default selection.
- `packages/harness/src/http-transport.ts` implements the opt-in loopback HTTP transport, URL validation, the
  one-POST-per-run call limit, and the controller-memory credential boundary.
- `packages/core/src/result.ts` and `result.schema.json` define the `result/1` contract and its parser. The parser
  rejects errors with stable codes: `identity`, `schema`, `score`, and `category`.
- `packages/runner/src/barrier.ts` implements the deterministic test barrier, restricted to a private test-owned
  directory with create-only markers.
- `packages/runner/src/branch.ts` builds the deterministic commit that applies a run patch, creates the local branch
  create-only, and reads and writes the `evidence/1` file.
- `packages/runner/src/errors.ts` defines `RunnerError`, the runner error type carrying a stable code.
- `packages/runner/src/fake-child.ts` and `packages/runner/src/fake.ts` are the deterministic fake executor. The
  fixture file `.patrol/fake.json` may override the target path, file content, and result fields, and may set
  deterministic timing controls (`delayMs`, `ignoreTerm`, `holdAfterEffectMs`) used by tests.
- `packages/runner/src/run.ts` owns a run: state, disposable workspace or turn directory, fake child process or
  in-process external call, validation, cancellation, and reconciliation.
- `packages/runner/src/state.ts` reads and writes the atomic `run/1` state file.
- `packages/runner/src/phase.ts` holds the recovery evidence for the window between taking the turn and recording
  the child: the create-only `turn-proof/1` record, the atomic write-ahead `phase/1` marker, and the atomic
  publication of the validated external `executor-result.json`.
- `packages/runner/src/turn-root.ts` owns the stable per-repository turn root, publishes atomic owner evidence
  before acquiring resources, and verifies ownership before any cleanup.
- `apps/cli/src/main.ts` is the `patrol` command. It only composes the runner and the forge and prints the outcome.

## Command and run identity

`patrol run --repo <fixture> --card <card.md>` runs one card against a repository whose `HEAD` must equal the card
base. The default executor is the deterministic fake. An explicit opt-in adds
`--executor external --url <loopback-url> [--timeout-ms <ms>]`; the external credential, when needed, is read from
`PATROL_EXTERNAL_API_KEY` into the controller's memory. The card content (base, allowlist, brief) produces a stable
run key. Distinct cards in the same repository get distinct keys.

The run state lives in the repository's Git metadata, outside the checkout and working tree:

```text
.git/patrol/runs/<run-key>/state.json
.git/patrol/runs/<run-key>/effect/change.patch
.git/patrol/runs/<run-key>/effect/receipt.json
.git/patrol/runs/<run-key>/effect/evidence.json
```

`state.json` uses schema `run/1`. It stores the run identity (`key`, task identity, base, card digest), status
(`prepared`, `running`, `completed`, `reviewed`, `interrupted`, or `failed`), cause, controller PID, child PID,
workspace paths, effect metadata, and `result` (the validated `result/1` payload for a `reviewed` run, otherwise
`null`). A `reviewed` state has `effect: null`, no PID and no workspace paths. State writes are atomic (temporary
file plus rename).

The identity is written as `prepared` before any turn or effect starts. A second invocation of the same card reopens
the same run by that key and never creates a second effect.

## Lifecycle

1. Validate the card and that the repository `HEAD` matches the card base.
2. On a new run, write `prepared` with the identity, then acquire the private turn directory
   `<git-dir>/patrol/turns/<run-key>` and publish its `owner.json` (`turn-owner/1`: run key, canonical Git
   directory, and turn root) atomically before acquiring any resource. Write `running` with the workspace paths
   and controller PID, then create a disposable Git worktree from the base at `<turn-dir>/workspace`.
3. Start the fake executor as a detached child process in its own process group, record its PID in the state, and
   wait for it. A deterministic test barrier can hold the controller after the spawn and before the PID is recorded.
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
   `prepared` or `running` with a dead controller and decides only on positive evidence.

   Two records carry that evidence, and both live in the run directory. `turn-proof/1`
   (`{ schema, runKey, nonce }`) is published create-only when the turn is acquired and is kept until the terminal
   state is persisted and the cleanup is done, so a crashed cleanup can be retried. `phase/1`
   (`{ schema, runKey, nonce, phase }`) is written atomically, write-ahead, before each step that can leave
   something behind: `worktree-pre` before the worktree is created, `worktree-invoke` immediately before the
   `git worktree add` call, `worktree-done` only after it returned successfully, `executor-invoke` immediately
   before the external HTTP call, `executor-responded` immediately after the validated result file is published and
   before the terminal `reviewed` state, and `spawn-attempted` immediately before the fake child spawn. A phase write that
   does not succeed stops the step it precedes, and an older phase is never reused as authorisation for an
   operation already started.

   | state | reopening does |
   | --- | --- |
   | `prepared` | the O2.2a cleanup path, as before |
   | `running`, `childPid` recorded | the P2 path, unchanged |
   | `running`, null `childPid`, phase `worktree-pre` or `worktree-done` | proves the Git command is not in flight, cleans its own worktree and turn directory with the ownership rules of O2.2a, writes `interrupted`, sends no signal |
   | `running`, null `childPid`, phase `worktree-invoke` | refuses with `error: state:` and preserves everything: a worktree command may be running |
   | `running`, null `childPid`, phase `executor-invoke`, no valid `executor-result.json` | refuses with `error: state:` before ownership resolution, signaling or cleanup and preserves everything: an external HTTP call may be in flight and is never repeated |
   | `running`, null `childPid`, phase `executor-invoke` or `executor-responded`, valid `executor-result.json` | validates the result with the same `result/1` parser, cleans ownership, writes `reviewed` with `result` and `effect: null`, discards the phase/proof and only then removes `executor-result.json`; zero HTTP |
   | `running`, null `childPid`, phase `executor-responded`, missing or invalid `executor-result.json` | refuses with `error: state:` and preserves everything; zero HTTP |
   | `running`, null `childPid`, phase `spawn-attempted` | refuses with `error: state:` and preserves everything: a child may exist |
   | `running`, null `childPid`, no proof, no phase, unreadable or invalid JSON, or a run key/nonce that does not match the proof | refuses with `error: state:` and preserves everything |

   For an allowed cleanup, the run computes the same stable turn root from the Git directory, inventories the root,
   and verifies the persisted state paths plus the run's owner evidence before touching any path; missing or invalid
   evidence, or a symlinked root, entry or owner, is refused with an explicit `state` error and nothing is removed.
   When a recorded `childPid` is alive, the existing recorded-child check and SIGKILL path for that PID's process
   group runs before cleanup. It removes only the exact worktree entry at `<turn-dir>/workspace` and the owned turn
   directory (never a repository-wide prune), removes temporary files, preserves any effect already written, writes
   `interrupted` with the cause, and only then removes the phase and proof records. No local branch or evidence
   exists for an interrupted run. Re-invoking an interrupted run reports the stored state without running the turn
   again.

A run with a distinct card key can still run in the same repository.

## External executor path (opt-in in-process HTTP)

`patrol run --executor external --url <loopback-url> [--timeout-ms <ms>]` substitutes the in-process HTTP executor
for the fake child in that run. The default remains the fake, `CI_EXECUTORS` contains only `fake`, and no provider
or public-network client is implemented; only the loopback transport exists, with a local stub in tests.

1. Before creating run state, the runner validates the opt-in configuration: the URL must target `127.0.0.1` or
   `::1` (no other host, no userinfo, query or fragment), the credential must be present in controller memory, and
   the timeout must be positive. It runs the offline preflight against the real prompt and canonical example and
   renders the actual prompt with the card's task identity, brief and allowlist (reusing `runPreflight` and
   `renderPromptTemplate`). Failure here makes no HTTP call.
2. The new run acquires the private turn directory, owner evidence and `turn-proof/1` as usual, writes `running`
   with the turn-root path and `childPid: null`, and publishes the write-ahead phase `executor-invoke`. A phase
   publication failure stops before the HTTP call. There is no worktree, no `spawn-attempted`, no fake child, no
   `turn.json`, no `effect/`, no local branch, no `evidence/1` and no `receipt/1` in this path; `childPid` stays
   null throughout.
3. The loopback transport sends one POST with JSON `{ prompt, task, workspace }` and the credential only in the
   `Authorization: Bearer` header; it refuses redirects and never puts the credential in the URL, body, error text
   or logs. The response body is required to be JSON; it is rejected if it echoes the credential, contains a
   placeholder, is not valid `result/1`, or exceeds the timeout (default 120000 ms, measured with `AbortSignal`).
   There is no retry on timeout, HTTP error or invalid result. A transport instance permits one POST per run and
   refuses a second attempt with the `limit` code.
4. On a valid result, the runner validates it with the real `result/1` parser, publishes `executor-result.json`
   atomically (temporary file plus rename), publishes the phase `executor-responded`, and only then writes the
   terminal state `reviewed` with `effect: null`, no PIDs or workspace paths, and the validated payload in
   `state.result`. Only after the terminal state is written does it discard the phase/proof, remove
   `executor-result.json`, and remove the owned turn directory. The command prints `status: reviewed` with the
   result JSON. Reopening a `reviewed` run returns the stored result and makes zero HTTP calls; any leftover
   `executor-result.json`/phase after `reviewed` is inert and cleaned best-effort.
   A hard kill after `executor-result.json` is valid — with phase still `executor-invoke` or already
   `executor-responded` — completes to `reviewed` on reopening with zero HTTP calls. If the result file is absent or
   invalid, reopening refuses with `error: state:` and preserves everything without a new POST. A SIGINT/SIGTERM
   during the external POST aborts the adapter's controller through the controller `AbortSignal`, makes no retry,
   cleans the owned turn resources, keeps the run directory, and writes `interrupted` with the exact cause
   `cancelled while waiting external response` (ignoring transport error text); reopening that interrupted run makes
   no HTTP call. After `executor-responded` is published, SIGINT/SIGTERM still completes to `reviewed`. Timeout
   keeps the fixed cause `executor: external turn timed out`.
5. Failures before the terminal state (phase publication, timeout, transport error, invalid response) follow the
   existing failure cleanup and persist `failed`; later invocations report the stored failure and do not call
   again. `receipt/1`, `evidence/1` and `result/1` contracts are unchanged.

Credential, ownership and duration: the runner owns the turn directory, Git state and cleanup; the external adapter
and transport receive only the prompt, task identity and workspace path for the bounded call and never receive
forge credentials in child or Git environments. The credential stays in controller and transport memory, is
removed from the controller environment before child/Git calls, and is absent from argv, URLs, prompt, request
body, turn directory, phase/proof records, state, result, receipt, error messages and test-stub output. The timeout
bound plus `AbortSignal` limits the controller's wait; killing the controller or aborting the local request does not
prove the remote provider stopped, so reopening never repeats the call. `ExternalExecutorAdapter` receives the
controller's `AbortSignal` and aborts its internal request controller on cancellation and on timeout.

## Operator-attested abandon

`patrol abandon [--repo <dir>] --run <run-key> --attest <text>` releases one stuck `running` run only with a
non-empty attestation flag (no default and no interactive prompt; the text stays in argv and is never printed). It
never signals a process or uses `ps`; a live `controllerPid` detected by signal 0 refuses without writing or
removing anything. It refuses without changing anything when the state is not `running`, `childPid` is not null, the
turn proof is missing/invalid/of another run, the turn directory ownership fails, `executor-result.json` is valid or
invalid, or the phase is anything other than absent (`phase/1` missing) or `executor-invoke` with the same run key
and proof nonce. Other phases (`worktree-*`, `spawn-attempted`, `executor-responded`, unknown) and
`prepared`/terminal states are refused.

Before any removal it publishes the local audit record `<git-dir>/patrol/abandoned/<run-key>.json` with schema
`abandoned/1` (`run`, `cause: "abandoned by operator"`, `at` ISO time, and `attestationSha256`; no raw attestation,
secret or machine path) atomically and create-only, with fsync. It then removes the owned turn directory using the
O2.2a ownership rules and removes the whole run directory (state, phase, proof and any result), without persisting
`interrupted`. The command prints `status: interrupted` with `cause: abandoned by operator` (exit code 1, like an
interrupted run); the record is audit only and does not lock the key. The next `patrol run` for the same card is a
new attempt with a fresh turn proof nonce and a new transport instance (one POST), and never reads an old result; an
in-flight old response is discarded. A crash after the durable record but before cleanup leaves the run directory:
the next `patrol run` refuses with `error: state:` without creating a transport or writing `failed`, and a second
`patrol abandon` with the flag completes the removal without HTTP. When the run directory is already gone and the
record exists, the next `patrol run` is a new attempt and may POST.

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

## Local forge

`patrol forge --repo <dir> --run <run-key> --bare <dir>` publishes a completed run into a local bare repository. It
consumes only what the run already left on disk and never starts a turn. The order is fixed so that a refusal leaves
the destination untouched:

1. The run exists under the repository's Git directory and its state says `completed`; any other status is refused.
2. The patch exists, the receipt (`receipt/1`) is readable, and the patch hash matches the receipt.
3. `evidence/1` exists, belongs to this run, and names the same base and the same patch hash.
4. The recorded commit exists in the source repository, its parent is the receipt base, and its tree equals the tree
   obtained by applying the patch to that base — which is what makes it the commit of this run.
5. The destination exists, is a directory and is a bare repository.
6. `refs/heads/patrol/<run-key>` is absent, or already at that commit (reported as `reused: true`). A branch at any
   other commit is refused and never moved.

Only after all six checks does the command copy the commit into the destination (`git fetch` of that object without a
fetch head) and create the ref with an empty expected old value, so a concurrent ref is never overwritten. There is no
remote, credential, push, pull request or network call.

## Harness prompt, preflight, and executor boundary

The first real harness is prepared offline; `patrol run` still defaults to the deterministic fake and no paid provider
call is made by the command or CI. The opt-in in-process HTTP path above is limited to loopback targets with a local
stub in tests.
`packages/harness/prompts/review-turn.v1.md` (`review-turn/1`) is the versioned review prompt and
`packages/harness/examples/result-review.v1.json` is the canonical `result/1` example with located findings. The
prompt template requires slots for task id, base and candidate, card brief, allowed paths and the canonical
example. Rendering defines instruction precedence (prompt/result contract, then card brief and allowlist, then
workspace files), embeds the canonical example, and fails with a `placeholder` error if any `{{...}}` placeholder
is left in the prompt or example; a missing required slot is a `prompt` error.

`runPreflight()` renders the real prompt with the canonical task inputs and passes the real example through
`parseResult` (`result/1`). The canonical example covers task identity, candidate, the `review` category, score and
findings with `path`/`line` location, `severity` and `message`. Missing finding locations fail with the parser's
`schema` code and a category outside the allowlist with `category`; preflight errors are fixed messages that do not
echo rejected example values. The preflight is deterministic, offline, writes no receipt, and runs in
`bun run check` and CI.

The external execution boundary is defined in `packages/harness/src/executor.ts`:

- `TurnExecutor` is the executor contract (`kind` and `execute(input)` returning raw `result/1` data for the runner
  to parse). `ExternalExecutorAdapter` implements `kind: "external"`; it renders the real review prompt, calls an
  injected `ExternalExecutorTransport` with `{ prompt, task, workspace }` and an `AbortSignal` plus `timeoutMs`
  (default 120000 ms), and rejects with an `executor` error on timeout, invalid response or transport failure
  without echoing transport error text.
- `StubExternalTransport` is the deterministic in-memory transport used by tests: it records requests and returns a
  cloned result without any network call. `LoopbackHttpTransport` is the only network transport in the repository
  and is restricted to loopback targets with a one-POST-per-run limit.
- `DEFAULT_EXECUTOR` is `fake`, `resolveExecutorKind()` returns `external` only when explicitly requested, and
  `CI_EXECUTORS` contains only `fake`. `patrol run` uses the deterministic fake child executor
  (`fake-child.ts`/`fake.ts`) unless the explicit `--executor external` opt-in is given.

Ownership and duration: the runner owns the disposable workspace/turn directory, Git state and cleanup for the
whole run; the external adapter and transport receive the workspace path only as input for the bounded call and
never remove resources, create refs or receive forge credentials. The adapter bounds a call with its timeout and
abort signal; the runner remains the owner of the turn lifecycle, and no provider call or paid model is made in CI.

## State storage and boundaries

State is file-based. One controller owns a run key at a time; stale runs are reconciled before any new work for that
key, so no database is needed. SQLite is not present.

The workspace is a disposable Git worktree inside the repository's Git metadata at
`<git-dir>/patrol/turns/<run-key>/workspace` and receives no forge credentials. The turn root is stable between
invocations and independent of `TMPDIR`; cleanup trusts only owner evidence verified before removal. See
[SECURITY.md](SECURITY.md) for the trust boundary and secret rules.

Not present yet: a provider-backed or public-network harness transport, paid model calls, remote forge integration
and pull requests; extensions, parallel runs, API, and UI.
