# Patrol

Patrol orchestrates software development workflows: `card -> harness turn -> delivery/review/PR` with human merge.

Patrol works standalone. Three optional extensions can be added when needed:

- **omnipatrol** — isolated execution runtime;
- **tracepatrol** — operational telemetry and event query;
- **contextpatrol** — deterministic, bounded repository context.

## Status

**Phase P0 (foundation).** This repository currently contains the Bun and TypeScript workspace setup, checks, and CI
workflow. No product command exists yet.

## Usage

Requires [Bun](https://bun.sh).

```sh
bun install
bun run check
```

## Documentation

- [AGENTS.md](AGENTS.md) — workflow, review rules, and scope limits

## License

MIT.
