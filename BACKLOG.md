# Backlog

Cards after P2. The maintainer promotes one card at a time. The order below is the suggested sequence;
a card starts only when its trigger is true.

- **Real harness.** Trigger: the maintainer authorizes one opt-in call on a trusted checkout, the card
  states a call and token cap, and a preflight at that SHA passes the real prompt and example through the
  parser, rejecting a missing finding location, a placeholder left in the prompt, and a category outside
  the list. CI keeps the fake executor.
- **Local branch and evidence.** Trigger: a finished run must leave one local branch and an evidence file
  whose head is that commit, and a second invocation on the same repo must not open another branch.
- **Local forge.** Trigger: the operator needs a local bare repository and one branch created from the
  receipt, with no remote and no pull request.
- **contextpatrol.** Trigger: a turn needs a deterministic snapshot chosen by commit, path list, and byte
  budget, pinned before the turn. Patrol still runs when the extension is absent.
- **tracepatrol.** Trigger: a run needs durable redacted operational events with a stable id, a scope, and
  deduplication, queried by run. Patrol still finishes when the extension is down, and the receipt records
  that telemetry was absent.
- **Pull request.** Trigger: the maintainer authorizes one push and one pull request on a test repository.
  The credential stays in the Patrol process, the workspace has none, and a person merges.
- **Dogfood.** Trigger: the maintainer asks Patrol to open Patrol's next pull request. The human path stays
  available, and the first card is a low-risk change.
- **omnipatrol.** Trigger: the maintainer wants a turn isolated from untrusted input. The same suite passes
  on the local workspace and on the isolated runtime, and the sandbox denies network. Patrol still runs on
  the local workspace when the extension is absent. Forge and pull requests stay in Patrol.
- **Personas and stats.** Trigger: turns already record which instructions ran, and the maintainer wants a
  content digest on the turn plus a query of return rate, turns per card, and tokens per card.
- **Several candidates and a rubric.** Trigger: real cards show that one candidate is not enough, at a
  threshold written on the card. A deterministic rule picks the result, and a tie or a failure stops with
  a reason.
- **Paid comparison.** Trigger: the maintainer writes the hypothesis, the case set, the cap, and the
  invalidation rule before any call. One round, and it never gates a phase.
- **API, UI, and MCP.** Trigger: the maintainer asks to operate outside the terminal. The interface talks
  only to Patrol. MCP is an operator edge and is not available inside the sandbox.
- **Daemon, install, update, and rollback.** Trigger: foreground use is no longer enough, or a second
  machine is in scope. Install, restart, and removal each have their own proof, and removal checks
  ownership before it deletes.
- **Second engine.** Trigger: the isolated-runtime card needs Docker or Apple. That engine is its own card
  with its own proof, and it stays off the default CI job.
- **Lesson store.** Trigger: tracepatrol already answers queries for redacted events, and the maintainer
  asks for a lesson store as a separate API from event append.
- **Code graph.** Trigger: the snapshot card is in use, and the maintainer asks for a code graph or an
  external documentation source.
- **GitHub App or a second forge.** Trigger: more than one operator, or a third-party repository, is in
  scope.
