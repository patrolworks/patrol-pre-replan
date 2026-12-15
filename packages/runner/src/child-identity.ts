import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { RunnerError } from "./errors.ts";

/**
 * Identity of the fake turn process.
 *
 * Existence of a pid is read from a full pid listing, so an empty answer for one field can never be mistaken for
 * a missing process: it is an incomplete inspection and it refuses. Ownership is then proven from the process
 * itself, with every published field of an existing record taking part in the comparison.
 */
export const CHILD_IDENTITY_SCHEMA = "child/1";
export const CHILD_TOKEN_ENV = "PATROL_TURN_TOKEN";
export const CHILD_SCRIPT_NAME = "fake-child.ts";
export const CHILD_IDENTITY_FILE = "child.identity.json";

export interface ChildIdentity {
  schema: typeof CHILD_IDENTITY_SCHEMA;
  pid: number;
  pgid: number;
  startedAt: string;
  token: string;
  turn: string;
}

export interface ObservedProcess {
  pid: number;
  argv: string[];
  environment: string[];
  pgid: number;
  startedAt: string;
}

export interface ChildExpectation {
  token: string;
  turn: string;
  pgid?: number;
  startedAt?: string;
}

/** `absent` is proven by the pid listing; `unverifiable` never authorises a signal or a recovery report. */
export type ChildObservation =
  | { kind: "observed"; process: ObservedProcess }
  | { kind: "absent" }
  | { kind: "unverifiable"; reason: string };

export type ChildProof =
  | { ok: true; observed: ObservedProcess }
  | { ok: false; kind: "absent"; reason: string }
  | { ok: false; kind: "foreign"; reason: string }
  | { ok: false; kind: "unverifiable"; reason: string };

export type DeathCheck =
  | { kind: "gone" }
  | { kind: "alive" }
  | { kind: "unverifiable"; reason: string };

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

type PsResult = { ok: true; output: string } | { ok: false; reason: string };

function ps(args: string[]): PsResult {
  try {
    return {
      ok: true,
      output: execFileSync("ps", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    };
  } catch (error) {
    const failure = error as { message?: string };
    return { ok: false, reason: failure.message?.split("\n")[0] ?? "ps failed" };
  }
}

export function childToken(runDir: string): string {
  return createHash("sha256")
    .update(`patrol-child/1\n${resolve(runDir)}`)
    .digest("hex");
}

export function childIdentityPath(runDir: string): string {
  return join(runDir, CHILD_IDENTITY_FILE);
}

/** Every pid the kernel currently knows. Absence is only ever concluded from this list. */
function processIds(): Set<number> {
  const result = ps(["-eo", "pid="]);
  if (!result.ok) {
    throw new RunnerError("state", "process table cannot be read");
  }
  const ids = new Set<number>();
  for (const line of result.output.split("\n")) {
    const pid = Number(line.trim());
    if (Number.isInteger(pid) && pid > 0) ids.add(pid);
  }
  if (ids.size === 0) {
    throw new RunnerError("state", "process table cannot be read");
  }
  return ids;
}

function tokens(text: string): string[] {
  return text.split(/\s+/).filter((entry) => entry.length > 0);
}

/**
 * Environment entries of a process. On BSD, `ps -E` prints the command followed by the environment, so the two
 * are separated by comparing the merged text with the argv-only view: if the merged text does not start with
 * the argv, the origin of a value cannot be proven and the inspection refuses.
 */
function environmentEntries(
  pid: number,
  argv: string[],
): { kind: "ok"; entries: string[] } | { kind: "unverifiable"; reason: string } {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
      return { kind: "ok", entries: raw.split("\u0000").filter((entry) => entry.length > 0) };
    } catch {
      return { kind: "unverifiable", reason: "process environment cannot be read" };
    }
  }
  const merged = ps(["-Eww", "-p", String(pid), "-o", "command="]);
  if (!merged.ok) {
    return { kind: "unverifiable", reason: "process environment cannot be read" };
  }
  const argvText = argv.join(" ");
  const mergedText = merged.output.trimEnd();
  if (!mergedText.startsWith(argvText)) {
    return { kind: "unverifiable", reason: "command and environment cannot be told apart" };
  }
  return { kind: "ok", entries: tokens(mergedText.slice(argvText.length)) };
}

export function observeProcess(pid: number): ChildObservation {
  if (!Number.isInteger(pid) || pid <= 0) return { kind: "absent" };
  if (!processIds().has(pid)) return { kind: "absent" };
  const state = ps(["-p", String(pid), "-o", "stat="]);
  if (!state.ok || state.output.trim() === "") {
    return { kind: "unverifiable", reason: "process state cannot be read" };
  }
  if (state.output.trim().startsWith("Z")) return { kind: "absent" };
  const argvResult = ps(["-ww", "-p", String(pid), "-o", "args="]);
  const group = ps(["-p", String(pid), "-o", "pgid="]);
  const started = ps(["-p", String(pid), "-o", "lstart="]);
  if (!argvResult.ok || !group.ok || !started.ok) {
    return { kind: "unverifiable", reason: "process details cannot be read" };
  }
  const argv = tokens(argvResult.output);
  const startedAt = started.output.trim();
  const pgid = Number(group.output.trim());
  if (argv.length === 0 || startedAt === "" || !Number.isInteger(pgid)) {
    return { kind: "unverifiable", reason: "process details are incomplete" };
  }
  const environment = environmentEntries(pid, argv);
  if (environment.kind === "unverifiable") {
    return { kind: "unverifiable", reason: environment.reason };
  }
  return {
    kind: "observed",
    process: { pid, argv, environment: environment.entries, pgid, startedAt },
  };
}

/**
 * Prove that a pid is this run's child. Every present field of the published record is compared, and a value
 * that the platform cannot attribute to the environment (rather than the command line) is a refusal.
 */
export function proveChild(pid: number, expected: ChildExpectation): ChildProof {
  const observation = observeProcess(pid);
  if (observation.kind === "absent")
    return { ok: false, kind: "absent", reason: "process is absent" };
  if (observation.kind === "unverifiable") {
    return { ok: false, kind: "unverifiable", reason: observation.reason };
  }
  const observed = observation.process;
  if (!observed.argv.includes(expected.turn)) {
    return { ok: false, kind: "foreign", reason: "argv does not name this run" };
  }
  if (!observed.argv.some((entry) => basename(entry) === CHILD_SCRIPT_NAME)) {
    return { ok: false, kind: "foreign", reason: "argv does not name the turn executor" };
  }
  const marker = `${CHILD_TOKEN_ENV}=${expected.token}`;
  if (!observed.environment.includes(marker)) {
    return { ok: false, kind: "foreign", reason: "environment does not carry the run token" };
  }
  if (observed.argv.includes(marker)) {
    return { ok: false, kind: "unverifiable", reason: "the run token is on the command line" };
  }
  if (expected.pgid !== undefined) {
    if (observed.pgid !== expected.pgid) {
      return { ok: false, kind: "unverifiable", reason: "process group differs from the record" };
    }
  } else if (observed.pgid !== pid) {
    return {
      ok: false,
      kind: "unverifiable",
      reason: "process does not lead the group that would be signalled",
    };
  }
  if (expected.startedAt !== undefined && observed.startedAt !== expected.startedAt) {
    return {
      ok: false,
      kind: "unverifiable",
      reason: "process instance does not match the record",
    };
  }
  return { ok: true, observed };
}

/** Candidates from the pid listing plus an argv prefilter; ownership is still decided by `proveChild`. */
export function enumerateRunChildren(turnPath: string): number[] {
  const listing = ps(["-ww", "-eo", "pid=,args="]);
  if (!listing.ok) {
    throw new RunnerError("state", "run child processes cannot be enumerated");
  }
  const ids = processIds();
  const pids: number[] = [];
  for (const line of listing.output.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const command = match[2] ?? "";
    if (!command.includes(CHILD_SCRIPT_NAME) || !command.includes(turnPath)) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && ids.has(pid)) pids.push(pid);
  }
  return pids;
}

/** Death is confirmed against the observed instance; an unreadable process is not a confirmed death. */
export async function confirmGone(
  pid: number,
  startedAt: string,
  timeoutMs: number,
): Promise<DeathCheck> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const observation = observeProcess(pid);
    if (observation.kind === "absent") return { kind: "gone" };
    if (observation.kind === "unverifiable") {
      return { kind: "unverifiable", reason: observation.reason };
    }
    if (observation.process.startedAt !== startedAt) return { kind: "gone" };
    await sleep(25);
  }
  return { kind: "alive" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Publish the identity atomically: a crash leaves either no file or the complete record, never half of it. */
export function writeChildIdentity(runDir: string, identity: ChildIdentity): void {
  const target = childIdentityPath(runDir);
  const temporary = join(runDir, `.${CHILD_IDENTITY_FILE}.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(identity, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    linkSync(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new RunnerError("state", "run child identity already exists");
    }
    throw new RunnerError("state", "run child identity could not be published");
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function readChildIdentity(runDir: string): ChildIdentity | null {
  const file = childIdentityPath(runDir);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new RunnerError("state", "run child identity is unreadable");
  }
  if (
    !isRecord(raw) ||
    raw.schema !== CHILD_IDENTITY_SCHEMA ||
    typeof raw.pid !== "number" ||
    typeof raw.pgid !== "number" ||
    typeof raw.startedAt !== "string" ||
    typeof raw.token !== "string" ||
    typeof raw.turn !== "string"
  ) {
    throw new RunnerError("state", "run child identity is invalid");
  }
  return {
    schema: CHILD_IDENTITY_SCHEMA,
    pid: raw.pid,
    pgid: raw.pgid,
    startedAt: raw.startedAt,
    token: raw.token,
    turn: raw.turn,
  };
}
