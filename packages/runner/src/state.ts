import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ParsedResult, parseResult, type TaskIdentity } from "../../core/src/result.ts";
import { RunnerError } from "./errors.ts";

export type RunStatus =
  | "prepared"
  | "running"
  | "completed"
  | "reviewed"
  | "interrupted"
  | "failed";

export interface RunIdentity {
  key: string;
  task: TaskIdentity;
  base: string;
  cardDigest: string;
}

export interface RunEffect {
  patch: string;
  receipt: string;
  patchSha256: string;
}

export interface RunState {
  schema: "run/1";
  identity: RunIdentity;
  status: RunStatus;
  cause: string | null;
  controllerPid: number | null;
  childPid: number | null;
  workspace: string | null;
  workRoot: string | null;
  effect: RunEffect | null;
  result: ParsedResult | null;
}

const STATUSES: readonly RunStatus[] = [
  "prepared",
  "running",
  "completed",
  "reviewed",
  "interrupted",
  "failed",
];

export function stateFile(runDir: string): string {
  return join(runDir, "state.json");
}

export function writeState(runDir: string, state: RunState): void {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const target = stateFile(runDir);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, target);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isInteger(value));
}

function parseState(raw: unknown): RunState {
  if (!isRecord(raw) || raw.schema !== "run/1") {
    throw new RunnerError("state", "run state is unreadable");
  }
  if (!isRecord(raw.identity)) throw new RunnerError("state", "run state identity is missing");
  const identity = raw.identity;
  if (!isRecord(identity.task)) throw new RunnerError("state", "run state identity is invalid");
  const task = identity.task;
  if (
    typeof identity.key !== "string" ||
    typeof identity.base !== "string" ||
    typeof identity.cardDigest !== "string" ||
    typeof task.id !== "string" ||
    typeof task.base !== "string" ||
    typeof task.candidate !== "string"
  ) {
    throw new RunnerError("state", "run state identity is invalid");
  }
  if (typeof raw.status !== "string" || !STATUSES.includes(raw.status as RunStatus)) {
    throw new RunnerError("state", "run state status is invalid");
  }
  let effect: RunEffect | null = null;
  if (raw.effect !== null && raw.effect !== undefined) {
    if (
      !isRecord(raw.effect) ||
      typeof raw.effect.patch !== "string" ||
      typeof raw.effect.receipt !== "string" ||
      typeof raw.effect.patchSha256 !== "string"
    ) {
      throw new RunnerError("state", "run state effect is invalid");
    }
    effect = {
      patch: raw.effect.patch,
      receipt: raw.effect.receipt,
      patchSha256: raw.effect.patchSha256,
    };
  }
  if (
    !isStringOrNull(raw.cause) ||
    !isNumberOrNull(raw.controllerPid) ||
    !isNumberOrNull(raw.childPid) ||
    !isStringOrNull(raw.workspace) ||
    !isStringOrNull(raw.workRoot)
  ) {
    throw new RunnerError("state", "run state fields are invalid");
  }
  const taskIdentity: TaskIdentity = { id: task.id, base: task.base, candidate: task.candidate };
  let result: ParsedResult | null = null;
  if (raw.result !== null && raw.result !== undefined) {
    try {
      result = parseResult(taskIdentity, raw.result);
    } catch {
      throw new RunnerError("state", "run state result is invalid");
    }
  }
  const status = raw.status as RunStatus;
  if (status === "reviewed") {
    if (
      result === null ||
      effect !== null ||
      raw.controllerPid !== null ||
      raw.childPid !== null ||
      raw.workspace !== null ||
      raw.workRoot !== null
    ) {
      throw new RunnerError("state", "reviewed run state is invalid");
    }
  } else if (result !== null) {
    throw new RunnerError("state", "run state result is unexpected");
  }
  return {
    schema: "run/1",
    identity: {
      key: identity.key,
      base: identity.base,
      cardDigest: identity.cardDigest,
      task: taskIdentity,
    },
    status,
    cause: raw.cause,
    controllerPid: raw.controllerPid,
    childPid: raw.childPid,
    workspace: raw.workspace,
    workRoot: raw.workRoot,
    effect,
    result,
  };
}

export function readState(runDir: string): RunState | null {
  const file = stateFile(runDir);
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new RunnerError("state", "run state is unreadable");
  }
  return parseState(parsed);
}
