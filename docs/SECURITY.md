# Security

## Trust boundary

`local-trusted` runs under the operator's user account. A disposable workspace provides no isolation
from files or resources that account can access. Use this mode only with repositories and inputs you trust.

## Secrets

Keep secrets out of process arguments, logs, run receipts, fixtures, error messages, and commits. Redact
receipts before writing them. Keep forge credentials outside the turn workspace and its process environment.

Use a synthetic token in tests. Verify that it is absent from process arguments, captured output, and the
written receipt.

For the opt-in external executor, `PATROL_EXTERNAL_API_KEY` is read into controller memory and removed from the
environment before Git or child commands. It is sent only in the HTTP `Authorization` header to a loopback URL;
it never appears in argv, URLs, prompts, request bodies, turn directories, phase/proof records, state, results,
error messages or logs. Transport errors use fixed messages and reject responses that echo the credential. Cancelling
the local request does not prove the remote provider stopped; reopening never repeats the call.

`patrol abandon` never signals a process and never uses `ps`. Its attestation text stays in argv and is hashed into
the local `abandoned/1` audit record; the raw text, secrets and machine paths are not written to the record or
printed.

## Reporting a vulnerability

Report vulnerabilities privately through
[GitHub Security Advisories](https://github.com/patrolworks/patrol/security/advisories/new).
Include the affected version or commit, the impact, and reproduction steps using synthetic data.
