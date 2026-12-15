#!/usr/bin/env bun
import { argv, exit, stderr, stdout } from "node:process";
import { CardError } from "../../../packages/core/src/card.ts";
import { ResultError } from "../../../packages/core/src/result.ts";
import { ForgeError } from "../../../packages/forge/src/errors.ts";
import { publishRun } from "../../../packages/forge/src/local.ts";
import { HarnessError } from "../../../packages/harness/src/errors.ts";
import type { ExecutorKind } from "../../../packages/harness/src/executor.ts";
import { EXTERNAL_CREDENTIAL_ENV } from "../../../packages/harness/src/http-transport.ts";
import { RunnerError } from "../../../packages/runner/src/errors.ts";
import { abandonRun, type RunOptions, runCard } from "../../../packages/runner/src/run.ts";

const USAGE =
  "usage: patrol run --repo <dir> --card <file> [--executor fake|external --url <loopback-url> " +
  "[--timeout-ms <ms>]]\n" +
  "       patrol forge --repo <dir> --run <run-key> --bare <dir>\n" +
  "       patrol abandon [--repo <dir>] --run <run-key> --attest <text>";

function usageError(message: string): never {
  stderr.write(`error: usage: ${message}\n${USAGE}\n`);
  exit(2);
}

interface ParsedRunArgs {
  repo: string;
  card: string;
  executor: ExecutorKind;
  url: string | undefined;
  timeoutMs: number | undefined;
}

function parseRunArgs(args: readonly string[]): ParsedRunArgs {
  const values = new Map<string, string>();
  const allowed = ["--repo", "--card", "--executor", "--url", "--timeout-ms"];
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index] ?? "";
    let name = raw;
    let inline: string | undefined;
    if (raw.startsWith("--") && raw.includes("=")) {
      const separator = raw.indexOf("=");
      name = raw.slice(0, separator);
      inline = raw.slice(separator + 1);
    }
    if (!allowed.includes(name)) usageError(`unexpected argument: ${raw}`);
    const value = inline ?? args[index + 1];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) {
      usageError(`${name} requires a value`);
    }
    values.set(name, value);
    if (inline === undefined) index += 1;
  }
  const repo = values.get("--repo");
  const card = values.get("--card");
  if (repo === undefined || repo.length === 0) usageError("--repo is required");
  if (card === undefined || card.length === 0) usageError("--card is required");
  const executorRaw = values.get("--executor") ?? "fake";
  if (executorRaw !== "fake" && executorRaw !== "external") {
    usageError("--executor must be fake or external");
  }
  const url = values.get("--url");
  const timeoutRaw = values.get("--timeout-ms");
  let timeoutMs: number | undefined;
  if (timeoutRaw !== undefined) {
    if (!/^[1-9]\d*$/.test(timeoutRaw)) usageError("--timeout-ms must be a positive integer");
    timeoutMs = Number(timeoutRaw);
    if (!Number.isSafeInteger(timeoutMs)) usageError("--timeout-ms must be a positive integer");
  }
  if (executorRaw === "external") {
    if (url === undefined) usageError("--executor external requires --url");
  } else {
    if (url !== undefined) usageError("--url requires --executor external");
    if (timeoutMs !== undefined) usageError("--timeout-ms requires --executor external");
  }
  return { repo, card, executor: executorRaw, url, timeoutMs };
}

function parseAbandonArgs(args: readonly string[]): {
  repo: string;
  run: string;
  attestation: string;
} {
  const values = new Map<string, string>();
  const allowed = ["--repo", "--run", "--attest"];
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index] ?? "";
    const [name, inline] =
      raw.startsWith("--") && raw.includes("=")
        ? [raw.slice(0, raw.indexOf("=")), raw.slice(raw.indexOf("=") + 1)]
        : [raw, undefined];
    if (!allowed.includes(name)) usageError(`unexpected argument: ${raw}`);
    const next = inline ?? args[index + 1];
    if (next === undefined || (inline === undefined && next.startsWith("--"))) {
      usageError(`${name} requires a value`);
    }
    values.set(name, next);
    if (inline === undefined) index += 1;
  }
  const repo = values.get("--repo") ?? ".";
  const run = values.get("--run");
  const attestation = values.get("--attest");
  if (repo.length === 0) usageError("--repo requires a non-empty value");
  if (run === undefined || run.length === 0) usageError("--run is required");
  if (attestation === undefined || attestation.trim().length === 0) {
    usageError("--attest is required and must be non-empty");
  }
  return { repo, run, attestation };
}

function parseForgeArgs(args: readonly string[]): { repo: string; run: string; bare: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const [name, inline] =
      arg.startsWith("--") && arg.includes("=")
        ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
        : [arg, undefined];
    if (name !== "--repo" && name !== "--run" && name !== "--bare") {
      usageError(`unexpected argument: ${arg}`);
    }
    const next = inline ?? args[index + 1];
    if (next === undefined || (inline === undefined && next.startsWith("--"))) {
      usageError(`${name} requires a value`);
    }
    values.set(name, next);
    if (inline === undefined) index += 1;
  }
  const repo = values.get("--repo");
  const run = values.get("--run");
  const bare = values.get("--bare");
  if (repo === undefined || repo.length === 0) usageError("--repo is required");
  if (run === undefined || run.length === 0) usageError("--run is required");
  if (bare === undefined || bare.length === 0) usageError("--bare is required");
  return { repo, run, bare };
}

function fail(code: string, message: string): never {
  stderr.write(`error: ${code}: ${message}\n`);
  exit(1);
}

async function main(): Promise<void> {
  const envCredential = process.env[EXTERNAL_CREDENTIAL_ENV] ?? null;
  delete process.env[EXTERNAL_CREDENTIAL_ENV];
  const [command, ...rest] = argv.slice(2);
  if (command === "--help" || command === "-h") {
    stdout.write(`${USAGE}\n`);
    return;
  }
  if (command === "forge") {
    const options = parseForgeArgs(rest);
    try {
      const outcome = publishRun(options);
      stdout.write(
        [
          "status: ok",
          `reused: ${outcome.reused ? "true" : "false"}`,
          `run: ${outcome.runKey}`,
          `base: ${outcome.base}`,
          `branch: ${outcome.branch}`,
          `commit: ${outcome.commit}`,
          `patch: ${outcome.patchSha256}`,
          `bare: ${outcome.bare}`,
          "",
        ].join("\n"),
      );
    } catch (error) {
      if (error instanceof ForgeError) fail(error.code, error.message);
      fail("internal", "unexpected failure");
    }
    return;
  }
  if (command === "abandon") {
    const options = parseAbandonArgs(rest);
    try {
      const outcome = await abandonRun(options);
      const lines = ["status: interrupted", `run: ${outcome.runKey}`];
      if (outcome.base !== null) lines.push(`base: ${outcome.base}`);
      if (outcome.task !== null) lines.push(`task: ${outcome.task.id}`);
      lines.push(`cause: ${outcome.cause}`, "");
      stdout.write(lines.join("\n"));
      process.exitCode = 1;
    } catch (error) {
      if (error instanceof RunnerError || error instanceof HarnessError) {
        fail(error.code, error.message);
      }
      fail("internal", "unexpected failure");
    }
    return;
  }
  if (command !== "run") usageError(command ? `unknown command: ${command}` : "missing command");
  const options = parseRunArgs(rest);
  const runOptions: RunOptions = {
    repo: options.repo,
    card: options.card,
    executor: options.executor,
  };
  if (options.executor === "external") {
    if (options.url === undefined) usageError("--executor external requires --url");
    runOptions.external = {
      url: options.url,
      credential: envCredential,
      timeoutMs: options.timeoutMs,
    };
  }
  try {
    const outcome = await runCard(runOptions);
    if (outcome.status === "reviewed") {
      stdout.write(
        [
          "status: reviewed",
          `reused: ${outcome.reused ? "true" : "false"}`,
          `run: ${outcome.runKey}`,
          `base: ${outcome.base}`,
          `task: ${outcome.task.id}`,
          `candidate: ${outcome.result.candidate}`,
          `category: ${outcome.result.category}`,
          `score: ${outcome.result.score}`,
          `findings: ${outcome.result.findings.length}`,
          `result: ${JSON.stringify(outcome.result)}`,
          "",
        ].join("\n"),
      );
      return;
    }
    if (outcome.status === "interrupted") {
      const lines = [
        "status: interrupted",
        `run: ${outcome.runKey}`,
        `base: ${outcome.base}`,
        `task: ${outcome.task.id}`,
        `cause: ${outcome.cause}`,
      ];
      if (outcome.patchPath !== null && outcome.receiptPath !== null) {
        lines.push(`patch: ${outcome.patchPath}`, `receipt: ${outcome.receiptPath}`);
      }
      lines.push("");
      stdout.write(lines.join("\n"));
      process.exitCode = 1;
      return;
    }
    stdout.write(
      [
        "status: ok",
        `reused: ${outcome.reused ? "true" : "false"}`,
        `run: ${outcome.runKey}`,
        `base: ${outcome.base}`,
        `task: ${outcome.task.id}`,
        `candidate: ${outcome.candidate}`,
        `category: ${outcome.category}`,
        `score: ${outcome.score}`,
        `patch: ${outcome.patchPath}`,
        `receipt: ${outcome.receiptPath}`,
        `branch: ${outcome.branch}`,
        `commit: ${outcome.commit}`,
        `evidence: ${outcome.evidencePath}`,
        "",
      ].join("\n"),
    );
  } catch (error) {
    if (
      error instanceof ResultError ||
      error instanceof RunnerError ||
      error instanceof HarnessError ||
      error instanceof CardError ||
      error instanceof ForgeError
    ) {
      fail(error.code, error.message);
    }
    fail("internal", "unexpected failure");
  }
}

await main();
