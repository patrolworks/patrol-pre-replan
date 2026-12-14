# Patrol

Patrol orchestrates software development workflows: `card -> harness turn -> delivery/review/PR` with human merge.

Patrol works standalone. Three optional extensions can be added when needed:

- **omnipatrol** — isolated execution runtime;
- **tracepatrol** — operational telemetry and event query;
- **contextpatrol** — deterministic, bounded repository context.

## Status

**Phase P0 (foundation).** This repository currently contains the Bun and TypeScript workspace setup, checks, and CI
workflow. No product command exists yet; `P1` and `P2` are specified in [PHASES.md](PHASES.md).

## Usage

Requires [Bun](https://bun.sh).

```sh
bun install
bun run check
```

## Documentation

- [PHASES.md](PHASES.md) — frozen horizon (`P0`–`P2`), demos, and acceptance criteria
- [BACKLOG.md](BACKLOG.md) — deferred work and entry triggers
- [AGENTS.md](AGENTS.md) — workflow, review rules, and scope limits

## License

MIT.
