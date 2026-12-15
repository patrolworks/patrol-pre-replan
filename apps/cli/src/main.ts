#!/usr/bin/env bun
import { argv, exit, stderr, stdout } from "node:process";
import { CardError } from "../../../packages/core/src/card.ts";
import { ResultError } from "../../../packages/core/src/result.ts";
import { ForgeError } from "../../../packages/forge/src/errors.ts";
import { publishRun } from "../../../packages/forge/src/local.ts";
import { RunnerError } from "../../../packages/runner/src/errors.ts";
import { runCard } from "../../../packages/runner/src/run.ts";

const USAGE =
  "usage: patrol run --repo <dir> --card <file>\n" +
  "       patrol forge --repo <dir> --run <run-key> --bare <dir>";

function usageError(message: string): never {
  stderr.write(`error: usage: ${message}\n${USAGE}\n`);
  exit(2);
}

function parseRunArgs(args: readonly string[]): { repo: string; card: string } {
  let repo: string | undefined;
  let card: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--repo" || arg === "--card") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        usageError(`${arg} requires a value`);
      }
      if (arg === "--repo") repo = value;
      else card = value;
      index += 1;
    } else if (arg?.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else if (arg?.startsWith("--card=")) {
      card = arg.slice("--card=".length);
    } else {
      usageError(`unexpected argument: ${arg ?? ""}`);
    }
  }
  if (repo === undefined || repo.length === 0) usageError("--repo is required");
  if (card === undefined || card.length === 0) usageError("--card is required");
  return { repo, card };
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
  if (command !== "run") usageError(command ? `unknown command: ${command}` : "missing command");
  const options = parseRunArgs(rest);
  try {
    const outcome = await runCard(options);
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
      error instanceof CardError ||
      error instanceof ForgeError
    ) {
      fail(error.code, error.message);
    }
    fail("internal", "unexpected failure");
  }
}

await main();
