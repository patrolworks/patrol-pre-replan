import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RunnerError } from "./errors.ts";

/**
 * Recovery evidence for the window between taking the turn and recording the child.
 *
 * `turn-proof/1` is written once, create-only, when the turn is acquired, and lives in the run directory so it
 * survives the cleanup of the turn directory: it is the independent record of which nonce belongs to this run.
 * `phase/1` is a write-ahead marker published atomically before each step that can leave a resource behind, and it
 * is only ever trusted when its run key and nonce match that proof.
 */
export const TURN_PROOF_SCHEMA = "turn-proof/1";
export const PHASE_SCHEMA = "phase/1";
export const TURN_PROOF_FILE = "turn-proof.json";
export const PHASE_FILE = "phase.json";
export const EXECUTOR_RESULT_FILE = "executor-result.json";

export const PHASES = [
  "worktree-pre",
  "worktree-invoke",
  "worktree-done",
  "executor-invoke",
  "executor-responded",
  "spawn-attempted",
] as const;

export type RunPhase = (typeof PHASES)[number];

export interface TurnProof {
  schema: typeof TURN_PROOF_SCHEMA;
  runKey: string;
  nonce: string;
}

export interface RunPhaseRecord {
  schema: typeof PHASE_SCHEMA;
  runKey: string;
  nonce: string;
  phase: RunPhase;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(file: string, label: string): unknown | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new RunnerError("state", `${label} is unreadable`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new RunnerError("state", `${label} is unreadable`);
  }
}

export function newRunNonce(): string {
  return randomBytes(16).toString("hex");
}

/** Publish the run's nonce once. A second acquisition of the same run never replaces it. */
export function writeTurnProof(runDir: string, runKey: string, nonce: string): void {
  const target = join(runDir, TURN_PROOF_FILE);
  const temporary = join(runDir, `.${TURN_PROOF_FILE}.${process.pid}.tmp`);
  const proof: TurnProof = { schema: TURN_PROOF_SCHEMA, runKey, nonce };
  writeFileSync(temporary, `${JSON.stringify(proof, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    linkSync(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new RunnerError("state", "run turn proof already exists");
    }
    throw new RunnerError("state", "run turn proof could not be published");
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Null when the run never published a proof; anything unreadable or invalid refuses. */
export function readTurnProof(runDir: string): TurnProof | null {
  const raw = readJson(join(runDir, TURN_PROOF_FILE), "run turn proof");
  if (raw === null) return null;
  if (
    !isRecord(raw) ||
    raw.schema !== TURN_PROOF_SCHEMA ||
    typeof raw.runKey !== "string" ||
    typeof raw.nonce !== "string" ||
    raw.nonce.length === 0
  ) {
    throw new RunnerError("state", "run turn proof is invalid");
  }
  return { schema: TURN_PROOF_SCHEMA, runKey: raw.runKey, nonce: raw.nonce };
}

/** Write-ahead: the phase is published atomically, and a failure here must stop the operation it precedes. */
export function writePhase(runDir: string, record: Omit<RunPhaseRecord, "schema">): void {
  const target = join(runDir, PHASE_FILE);
  const temporary = join(runDir, `.${PHASE_FILE}.${process.pid}.tmp`);
  const value: RunPhaseRecord = { schema: PHASE_SCHEMA, ...record };
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temporary, target);
  } catch {
    rmSync(temporary, { force: true });
    throw new RunnerError("state", "run phase could not be published");
  }
}

/** Null when no phase was published; anything unreadable or invalid refuses. */
export function readPhase(runDir: string): RunPhaseRecord | null {
  const raw = readJson(join(runDir, PHASE_FILE), "run phase");
  if (raw === null) return null;
  if (
    !isRecord(raw) ||
    raw.schema !== PHASE_SCHEMA ||
    typeof raw.runKey !== "string" ||
    typeof raw.nonce !== "string" ||
    typeof raw.phase !== "string" ||
    !(PHASES as readonly string[]).includes(raw.phase)
  ) {
    throw new RunnerError("state", "run phase is invalid");
  }
  return {
    schema: PHASE_SCHEMA,
    runKey: raw.runKey,
    nonce: raw.nonce,
    phase: raw.phase as RunPhase,
  };
}

/** Publish the validated external executor result atomically before the responded phase/terminal state. */
export function writeExecutorResult(runDir: string, result: unknown): void {
  const target = join(runDir, EXECUTOR_RESULT_FILE);
  const temporary = join(runDir, `.${EXECUTOR_RESULT_FILE}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temporary, target);
  } catch {
    rmSync(temporary, { force: true });
    throw new RunnerError("state", "external executor result could not be published");
  }
}

/** Both files live until the terminal state is persisted, so an interrupted cleanup can be retried. */
export function removePhaseEvidence(runDir: string): void {
  rmSync(join(runDir, PHASE_FILE), { force: true });
  rmSync(join(runDir, TURN_PROOF_FILE), { force: true });
}
