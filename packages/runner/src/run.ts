import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { type Card, isAllowedPath, parseCard } from "../../core/src/card.ts";
import { parseResult, ResultError, type TaskIdentity } from "../../core/src/result.ts";
import { barrierPoint } from "./barrier.ts";
import { assertBranchAvailable, ensureExisting } from "./branch.ts";
import {
  CHILD_TOKEN_ENV,
  type ChildIdentity,
  type ChildProof,
  childToken,
  confirmGone,
  enumerateRunChildren,
  observeProcess,
  proveChild,
  readChildIdentity,
  writeChildIdentity,
} from "./child-identity.ts";
import { RunnerError } from "./errors.ts";
import { readFixtureControls } from "./fake.ts";
import { type RunEffect, type RunState, readState, writeState } from "./state.ts";
import { acquireTurnDir, resolveOwnedTurn, type TurnPaths } from "./turn-root.ts";

export interface RunOptions {
  repo: string;
  card: string;
}

export interface RunSuccess {
  status: "ok";
  reused: boolean;
  runKey: string;
  base: string;
  task: TaskIdentity;
  candidate: string;
  category: string;
  score: number;
  patchPath: string;
  receiptPath: string;
  outputDir: string;
  branch: string;
  commit: string;
  evidencePath: string;
}

export interface RunInterrupted {
  status: "interrupted";
  runKey: string;
  base: string;
  task: TaskIdentity;
  cause: string;
  patchPath: string | null;
  receiptPath: string | null;
}

export type RunResult = RunSuccess | RunInterrupted;

interface ReceiptFile {
  schema: "receipt/1";
  base: string;
  candidate: string;
  category: string;
  score: number;
  patch: { file: string; sha256: string };
}

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface CancelSignal {
  cancelled: () => boolean;
  promise: Promise<"cancel">;
  dispose: () => void;
}

const CANCEL_GRACE_MS = 400;
const KILL_WAIT_MS = 2000;
const CHILD_SCRIPT = join(import.meta.dir, "fake-child.ts");

function git(cwd: string, args: string[], errorCode = "repo"): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const failure = error as { stderr?: string | Buffer; message?: string };
    const stderr =
      typeof failure.stderr === "string"
        ? failure.stderr
        : failure.stderr
          ? new TextDecoder().decode(failure.stderr)
          : "";
    const reason = stderr.trim().split("\n")[0] || failure.message?.split("\n")[0] || "git failed";
    throw new RunnerError(errorCode, reason);
  }
}

function taskIdentity(card: Card): TaskIdentity {
  const digest = createHash("sha256").update(`${card.base}\n${card.brief}`).digest("hex");
  return { id: digest.slice(0, 16), base: card.base, candidate: "fake-1" };
}

function cardDigest(card: Card): string {
  return createHash("sha256")
    .update(`patrol-card/1\n${card.base}\n${card.allow.join("\n")}\n---\n${card.brief}`)
    .digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    if (process.platform === "win32") process.kill(pid, signal);
    else process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
  }
}

function isRegisteredWorktree(repo: string, workspace: string): boolean {
  return git(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .some((line) => line === `worktree ${workspace}`);
}

function removeOwnedTurn(repo: string, paths: TurnPaths): void {
  let workspaceStat: ReturnType<typeof lstatSync> | null = null;
  try {
    workspaceStat = lstatSync(paths.workspace);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new RunnerError("state", "run workspace path cannot be inspected");
    }
  }
  if (workspaceStat !== null) {
    if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory()) {
      throw new RunnerError("state", "run workspace path is invalid");
    }
    if (isRegisteredWorktree(repo, paths.workspace)) {
      try {
        git(repo, ["worktree", "remove", "--force", paths.workspace], "workspace");
      } catch {
        rmSync(paths.workspace, { recursive: true, force: true });
      }
    }
  }
  rmSync(paths.turnDir, { recursive: true, force: true });
}

function cleanupTurnResources(
  repo: string,
  gitDir: string,
  runKey: string,
  state: Pick<RunState, "workspace" | "workRoot">,
): void {
  const owned = resolveOwnedTurn(gitDir, runKey, state);
  if (owned !== null) removeOwnedTurn(repo, owned);
}

function cleanupTempFiles(runDir: string): void {
  for (const name of [
    "turn.json",
    "result.json",
    "error.json",
    "child.ready",
    "child.identity.json",
  ]) {
    rmSync(join(runDir, name), { force: true });
  }
  if (!existsSync(runDir)) return;
  for (const entry of readdirSync(runDir, { withFileTypes: true })) {
    if (
      entry.name.startsWith(".effect-") ||
      entry.name.startsWith(`.${"child.identity.json"}.`) ||
      (entry.name.startsWith("state.json.") && entry.name.endsWith(".tmp"))
    ) {
      rmSync(join(runDir, entry.name), { recursive: true, force: true });
    }
  }
}

interface RunChildExpectation {
  token: string;
  turn: string;
  pgid?: number;
  startedAt?: string;
}

function runChildExpectation(runDir: string): RunChildExpectation {
  return { token: childToken(runDir), turn: join(runDir, "turn.json") };
}

/**
 * Expectation for one candidate. When the published record names that pid, every field it carries takes part
 * in the comparison; a candidate without a record must prove the instance from the process itself.
 */
function expectationFor(
  runDir: string,
  pid: number,
  identity: ChildIdentity | null,
): RunChildExpectation {
  const expected = runChildExpectation(runDir);
  if (identity !== null && identity.pid === pid) {
    return { ...expected, pgid: identity.pgid, startedAt: identity.startedAt };
  }
  return expected;
}

/** A record must describe this run before any of its fields are trusted. */
function recordForRun(runDir: string): ChildIdentity | null {
  const identity = readChildIdentity(runDir);
  if (identity === null) return null;
  const expected = runChildExpectation(runDir);
  if (identity.token !== expected.token || identity.turn !== expected.turn) {
    throw new RunnerError("state", "run child identity does not describe this run");
  }
  return identity;
}

/** Wait until the instance just started is observable and leads its own group. */
/**
 * Observe the instance that was just started. Returns null when the child already finished before it could be
 * observed: a finished turn needs no identity, because there is nothing left to prove before a signal.
 */
async function observeStartedChild(
  pid: number,
  child: ChildProcess,
): Promise<{ pgid: number; startedAt: string } | null> {
  const deadline = Date.now() + 3000;
  let last = "the process could not be observed";
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return null;
    const observation = observeProcess(pid);
    if (observation.kind === "observed") {
      // Group leadership is proven when the signal is sent, not here: on Linux the child may still be
      // joining its own session for a moment after the spawn returns.
      return { pgid: observation.process.pgid, startedAt: observation.process.startedAt };
    }
    if (observation.kind === "absent") return null;
    last = observation.reason;
    await sleep(25);
  }
  throw new RunnerError("state", `run child process identity cannot be established: ${last}`);
}

/** Proof that never throws: an unreadable process table becomes an `unverifiable` answer. */
function proveOrReason(pid: number, expected: RunChildExpectation): ChildProof {
  try {
    return proveChild(pid, expected);
  } catch (error) {
    const reason = error instanceof RunnerError ? error.message : "process cannot be inspected";
    return { ok: false, kind: "unverifiable", reason };
  }
}

type StopOutcome = { stopped: true } | { stopped: false; pid: number; reason: string };

/**
 * Stop the child this controller started. The child object decides whether a signal is allowed at all,
 * so an exited child whose pid could already belong to someone else is never signalled, and the identity
 * of the instance is proven before the signal and confirmed after it.
 */
async function stopOwnChild(
  child: ChildProcess | null,
  exitPromise: Promise<ChildExit> | null,
  runDir: string,
): Promise<StopOutcome> {
  if (child === null || exitPromise === null) return { stopped: true };
  const pid = child.pid;
  if (pid === undefined) return { stopped: true };
  if (child.exitCode !== null || child.signalCode !== null) return { stopped: true };
  const proof = proveOrReason(pid, expectationFor(runDir, pid, recordForRun(runDir)));
  if (!proof.ok) {
    if (proof.kind === "absent") return { stopped: true };
    return { stopped: false, pid, reason: proof.reason };
  }
  child.kill("SIGKILL");
  const exited = await Promise.race([
    exitPromise.then(() => true),
    sleep(KILL_WAIT_MS).then(() => false),
  ]);
  const death = await confirmGone(pid, proof.observed.startedAt, KILL_WAIT_MS);
  if (!exited) return { stopped: false, pid, reason: "exit was not confirmed" };
  if (death.kind !== "gone") {
    return {
      stopped: false,
      pid,
      reason: death.kind === "unverifiable" ? death.reason : "process is still alive",
    };
  }
  return { stopped: true };
}

/**
 * Stop one child of this run. A pid that this run explicitly links to itself (state `childPid` or the published
 * record) must prove it is that child: evidence that contradicts the link is a refusal, never a silent skip.
 */
async function stopProvenChild(
  pid: number,
  runDir: string,
  identity: ChildIdentity | null,
  linked: boolean,
): Promise<void> {
  const proof = proveChild(pid, expectationFor(runDir, pid, identity));
  if (proof.ok) {
    signalProcess(pid, "SIGKILL");
    const death = await confirmGone(pid, proof.observed.startedAt, KILL_WAIT_MS);
    if (death.kind === "unverifiable") {
      throw new RunnerError("state", `run child death cannot be confirmed: ${death.reason}`);
    }
    if (death.kind !== "gone") {
      throw new RunnerError("state", "run child process survived SIGKILL");
    }
    return;
  }
  if (proof.kind === "absent") return;
  if (proof.kind === "foreign" && !linked) return;
  throw new RunnerError("state", `run child process cannot be verified: ${proof.reason}`);
}

function effectPath(runDir: string, relative: string): string {
  return join(runDir, relative);
}

function effectFromDisk(runDir: string): RunEffect | null {
  const directory = join(runDir, "effect");
  const patchPath = join(directory, "change.patch");
  const receiptPath = join(directory, "receipt.json");
  if (!existsSync(patchPath) || !existsSync(receiptPath)) {
    if (existsSync(directory)) rmSync(directory, { recursive: true, force: true });
    return null;
  }
  const patchSha256 = createHash("sha256").update(readFileSync(patchPath)).digest("hex");
  return { patch: "effect/change.patch", receipt: "effect/receipt.json", patchSha256 };
}

function createCancelSignal(): CancelSignal {
  let requested = false;
  let resolveCancel: (() => void) | null = null;
  const promise = new Promise<"cancel">((resolvePromise) => {
    resolveCancel = () => resolvePromise("cancel");
  });
  const handler = (): void => {
    requested = true;
    resolveCancel?.();
  };
  process.on("SIGTERM", handler);
  process.on("SIGINT", handler);
  return {
    cancelled: () => requested,
    promise,
    dispose: () => {
      process.removeListener("SIGTERM", handler);
      process.removeListener("SIGINT", handler);
    },
  };
}

function childExitPromise(child: ChildProcess): Promise<ChildExit> {
  return new Promise<ChildExit>((resolveExit) => {
    let settled = false;
    const done = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      resolveExit({ code, signal });
    };
    child.once("exit", (code, signal) => done(code, signal));
    child.once("error", () => done(null, null));
  });
}

type CancelOutcome = { kind: "cancelled"; cause: string } | { kind: "unconfirmed"; reason: string };

/**
 * Controlled cancellation sends the same proof as recovery: neither TERM nor KILL leaves this function without the
 * identity of the instance being proven again just before the signal and its death confirmed afterwards.
 */
async function cancelChild(
  child: ChildProcess,
  exitPromise: Promise<ChildExit>,
  runDir: string,
): Promise<CancelOutcome> {
  const pid = child.pid;
  if (pid === undefined) return { kind: "cancelled", cause: "cancelled: child had already exited" };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { kind: "cancelled", cause: "cancelled: child had already exited" };
  }
  const first = proveOrReason(pid, expectationFor(runDir, pid, recordForRun(runDir)));
  if (!first.ok) {
    if (first.kind === "absent") {
      return { kind: "cancelled", cause: "cancelled: child had already exited" };
    }
    return { kind: "unconfirmed", reason: first.reason };
  }
  signalProcess(pid, "SIGTERM");
  const winner = await Promise.race([
    exitPromise.then(() => "exited" as const),
    sleep(CANCEL_GRACE_MS).then(() => "timeout" as const),
  ]);
  const afterTerm = await confirmGone(pid, first.observed.startedAt, KILL_WAIT_MS);
  if (afterTerm.kind === "unverifiable") return { kind: "unconfirmed", reason: afterTerm.reason };
  if (winner === "exited") {
    if (afterTerm.kind !== "gone") return { kind: "unconfirmed", reason: "process is still alive" };
    return { kind: "cancelled", cause: "cancelled: child terminated after TERM" };
  }
  if (afterTerm.kind === "gone") {
    return { kind: "cancelled", cause: "cancelled: child terminated after TERM" };
  }
  const second = proveOrReason(pid, expectationFor(runDir, pid, recordForRun(runDir)));
  if (!second.ok) {
    if (second.kind === "absent") {
      return { kind: "cancelled", cause: "cancelled: child terminated after TERM" };
    }
    return { kind: "unconfirmed", reason: second.reason };
  }
  signalProcess(pid, "SIGKILL");
  await Promise.race([exitPromise, sleep(KILL_WAIT_MS)]);
  const death = await confirmGone(pid, second.observed.startedAt, KILL_WAIT_MS);
  if (death.kind !== "gone") {
    return {
      kind: "unconfirmed",
      reason: death.kind === "unverifiable" ? death.reason : "process is still alive",
    };
  }
  return { kind: "cancelled", cause: "cancelled: child ignored TERM and was killed" };
}

function readChildError(runDir: string): { code: string; message: string } | null {
  const file = join(runDir, "error.json");
  if (!existsSync(file)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>).code === "string" &&
      typeof (parsed as Record<string, unknown>).message === "string"
    ) {
      const record = parsed as Record<string, unknown>;
      return { code: record.code as string, message: record.message as string };
    }
  } catch {
    return null;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readReceiptFile(path: string): ReceiptFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RunnerError("state", "run receipt is unreadable");
  }
  if (
    !isRecord(raw) ||
    raw.schema !== "receipt/1" ||
    typeof raw.base !== "string" ||
    typeof raw.candidate !== "string" ||
    typeof raw.category !== "string" ||
    typeof raw.score !== "number" ||
    !isRecord(raw.patch) ||
    typeof raw.patch.file !== "string" ||
    typeof raw.patch.sha256 !== "string"
  ) {
    throw new RunnerError("state", "run receipt is invalid");
  }
  return {
    schema: "receipt/1",
    base: raw.base,
    candidate: raw.candidate,
    category: raw.category,
    score: raw.score,
    patch: { file: raw.patch.file, sha256: raw.patch.sha256 },
  };
}

function successFromState(
  repo: string,
  runDir: string,
  state: RunState,
  task: TaskIdentity,
  reused: boolean,
): RunSuccess {
  const effect = state.effect;
  if (effect === null) throw new RunnerError("state", "completed run is missing its effect");
  const patchPath = effectPath(runDir, effect.patch);
  const receiptPath = effectPath(runDir, effect.receipt);
  if (!existsSync(patchPath) || !existsSync(receiptPath)) {
    throw new RunnerError("state", "completed run is missing its effect");
  }
  const receipt = readReceiptFile(receiptPath);
  const patchSha256 = createHash("sha256").update(readFileSync(patchPath)).digest("hex");
  if (patchSha256 !== receipt.patch.sha256 || patchSha256 !== effect.patchSha256) {
    throw new RunnerError("state", "run effect does not match its receipt");
  }
  const local = ensureExisting(repo, runDir, state.identity.key, task.base, patchPath, patchSha256);
  return {
    status: "ok",
    reused,
    runKey: state.identity.key,
    base: task.base,
    task,
    candidate: receipt.candidate,
    category: receipt.category,
    score: receipt.score,
    patchPath,
    receiptPath,
    outputDir: join(runDir, "effect"),
    branch: local.branch,
    commit: local.commit,
    evidencePath: local.evidencePath,
  };
}

function interruptedFromState(runDir: string, state: RunState, task: TaskIdentity): RunInterrupted {
  let patchPath: string | null = null;
  let receiptPath: string | null = null;
  if (state.effect !== null) {
    const candidatePatch = effectPath(runDir, state.effect.patch);
    const candidateReceipt = effectPath(runDir, state.effect.receipt);
    if (existsSync(candidatePatch) && existsSync(candidateReceipt)) {
      patchPath = candidatePatch;
      receiptPath = candidateReceipt;
    }
  }
  return {
    status: "interrupted",
    runKey: state.identity.key,
    base: task.base,
    task,
    cause: state.cause ?? "interrupted",
    patchPath,
    receiptPath,
  };
}

function failedState(error: unknown): Pick<RunState, "status" | "cause"> {
  if (error instanceof RunnerError || error instanceof ResultError) {
    return { status: "failed", cause: `${error.code}: ${error.message}` };
  }
  return { status: "failed", cause: "failed: unexpected failure" };
}

async function reconcile(
  repo: string,
  gitDir: string,
  runDir: string,
  runKey: string,
  state: RunState,
): Promise<RunState> {
  if (
    state.controllerPid !== null &&
    state.controllerPid !== process.pid &&
    isProcessAlive(state.controllerPid)
  ) {
    throw new RunnerError("run", "run is already active");
  }
  const owned = resolveOwnedTurn(gitDir, runKey, state);
  const identity = recordForRun(runDir);
  const turnPath = join(runDir, "turn.json");
  const linked = new Set<number>();
  if (state.childPid !== null && state.childPid !== process.pid) linked.add(state.childPid);
  if (identity !== null) linked.add(identity.pid);
  const discovered = enumerateRunChildren(turnPath);
  const candidates = new Set<number>([...linked, ...discovered]);
  for (const pid of candidates) {
    await stopProvenChild(pid, runDir, identity, linked.has(pid));
  }
  for (const pid of enumerateRunChildren(turnPath)) {
    const proof = proveChild(pid, expectationFor(runDir, pid, identity));
    if (proof.ok) throw new RunnerError("state", "run child process survived SIGKILL");
    if (proof.kind === "unverifiable") {
      throw new RunnerError("state", `run child process cannot be verified: ${proof.reason}`);
    }
  }
  if (owned !== null) removeOwnedTurn(repo, owned);
  cleanupTempFiles(runDir);
  const effect = effectFromDisk(runDir);
  state.status = "interrupted";
  state.cause = "interrupted: controller died before completion";
  state.controllerPid = null;
  state.childPid = null;
  state.workspace = null;
  state.workRoot = null;
  state.effect = effect;
  writeState(runDir, state);
  return state;
}

export async function runCard(options: RunOptions): Promise<RunResult> {
  const repo = resolve(options.repo);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    throw new RunnerError("repo", "repository directory does not exist");
  }
  let cardText: string;
  try {
    cardText = readFileSync(options.card, "utf8");
  } catch {
    throw new RunnerError("card", "card file cannot be read");
  }
  const card = parseCard(cardText);
  const head = git(repo, ["rev-parse", "--verify", "HEAD"]).trim().toLowerCase();
  if (head !== card.base) {
    throw new RunnerError("base", `card base ${card.base} does not match repository HEAD ${head}`);
  }
  const task = taskIdentity(card);
  const digest = cardDigest(card);
  const key = digest.slice(0, 24);
  const gitDir = realpathSync(resolve(repo, git(repo, ["rev-parse", "--absolute-git-dir"]).trim()));
  const runDir = join(gitDir, "patrol", "runs", key);

  const existing = readState(runDir);
  if (existing !== null) {
    const identity = existing.identity;
    if (
      identity.key !== key ||
      identity.cardDigest !== digest ||
      identity.base !== task.base ||
      identity.task.id !== task.id ||
      identity.task.base !== task.base ||
      identity.task.candidate !== task.candidate
    ) {
      throw new RunnerError("state", "run state identity does not match the card");
    }
    if (existing.status === "completed")
      return successFromState(repo, runDir, existing, task, true);
    if (existing.status === "interrupted") return interruptedFromState(runDir, existing, task);
    if (existing.status === "failed") {
      throw new RunnerError("failed", existing.cause ?? "run failed");
    }
    if (existing.status === "prepared" || existing.status === "running") {
      const reconciled = await reconcile(repo, gitDir, runDir, key, existing);
      return interruptedFromState(runDir, reconciled, task);
    }
    throw new RunnerError("state", "run state is invalid");
  }

  const state: RunState = {
    schema: "run/1",
    identity: { key, task, base: task.base, cardDigest: digest },
    status: "prepared",
    cause: null,
    controllerPid: process.pid,
    childPid: null,
    workspace: null,
    workRoot: null,
    effect: null,
  };
  writeState(runDir, state);
  const cancel = createCancelSignal();
  let terminal = false;
  let child: ChildProcess | null = null;
  let exitPromise: Promise<ChildExit> | null = null;
  try {
    const turn = acquireTurnDir(gitDir, key);
    const workspace = turn.workspace;
    await barrierPoint("before-work-root");
    state.status = "running";
    state.workspace = workspace;
    state.workRoot = turn.turnDir;
    writeState(runDir, state);
    git(repo, ["worktree", "add", "--detach", "--quiet", workspace, card.base], "base");
    const controls = readFixtureControls(workspace);
    const turnPath = join(runDir, "turn.json");
    writeFileSync(
      turnPath,
      JSON.stringify({
        workspace,
        task,
        resultPath: join(runDir, "result.json"),
        errorPath: join(runDir, "error.json"),
        readyPath: join(runDir, "child.ready"),
      }),
      "utf8",
    );
    child = spawn(process.execPath, [CHILD_SCRIPT, turnPath], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [CHILD_TOKEN_ENV]: childToken(runDir) },
    });
    const childPid = child.pid;
    if (childPid === undefined) throw new RunnerError("result", "fake turn could not start");
    exitPromise = childExitPromise(child);
    await barrierPoint("before-child-identity");
    const started = await observeStartedChild(childPid, child);
    if (started !== null) {
      writeChildIdentity(runDir, {
        schema: "child/1",
        pid: childPid,
        pgid: started.pgid,
        startedAt: started.startedAt,
        token: childToken(runDir),
        turn: turnPath,
      });
    }
    await barrierPoint("after-spawn");
    state.childPid = childPid;
    writeState(runDir, state);
    await barrierPoint("after-child-pid");
    const wait = exitPromise;
    const winner = await Promise.race([
      wait.then((exit) => ({ kind: "exit" as const, exit })),
      cancel.promise.then(() => ({ kind: "cancel" as const })),
    ]);
    if (winner.kind === "cancel" || cancel.cancelled()) {
      const cancelled = await cancelChild(child, wait, runDir);
      if (cancelled.kind === "unconfirmed") {
        // The child may still be alive: keep the identifiers so a later invocation can prove and stop it.
        state.status = "running";
        state.cause = null;
        state.controllerPid = null;
        state.childPid = childPid;
        writeState(runDir, state);
        cancel.dispose();
        terminal = true;
        throw new RunnerError(
          "state",
          `run child process could not be stopped: ${cancelled.reason}`,
        );
      }
      cleanupTurnResources(repo, gitDir, key, state);
      cleanupTempFiles(runDir);
      state.status = "interrupted";
      state.cause = cancelled.cause;
      state.controllerPid = null;
      state.childPid = null;
      state.workspace = null;
      state.workRoot = null;
      state.effect = effectFromDisk(runDir);
      writeState(runDir, state);
      terminal = true;
      cancel.dispose();
      return interruptedFromState(runDir, state, task);
    }
    cancel.dispose();
    const exit = winner.exit;
    if (exit.code !== 0) {
      const childError = readChildError(runDir);
      if (childError !== null) throw new RunnerError(childError.code, childError.message);
      throw new RunnerError("result", "fake turn failed");
    }
    let rawResult: unknown;
    try {
      rawResult = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8"));
    } catch {
      throw new RunnerError("result", "fake turn did not produce valid JSON");
    }
    const parsed = parseResult(task, rawResult);
    git(workspace, ["add", "-A"]);
    const changed = git(workspace, ["diff", "--cached", "--name-only", "-z"])
      .split("\u0000")
      .filter((name) => name !== "");
    if (changed.length === 0) {
      throw new RunnerError("result", "the fake turn produced no change");
    }
    for (const path of changed) {
      if (!isAllowedPath(path, card.allow)) {
        throw new RunnerError("path", `path is outside the card allowlist: ${path}`);
      }
    }
    const patch = git(workspace, ["diff", "--cached", "--no-ext-diff", "--binary"]);
    if (patch.length === 0) {
      throw new RunnerError("result", "the fake turn produced an empty patch");
    }
    const patchSha256 = createHash("sha256").update(patch).digest("hex");
    const receipt = {
      schema: "receipt/1",
      run: key,
      task: task.id,
      base: task.base,
      candidate: parsed.candidate,
      category: parsed.category,
      score: parsed.score,
      findings: parsed.findings.length,
      patch: { file: "change.patch", sha256: patchSha256 },
    };
    const effectTemp = join(runDir, `.effect-${process.pid}-${Date.now()}`);
    mkdirSync(effectTemp, { recursive: true, mode: 0o700 });
    writeFileSync(join(effectTemp, "change.patch"), patch, "utf8");
    writeFileSync(
      join(effectTemp, "receipt.json"),
      `${JSON.stringify(receipt, null, 2)}\n`,
      "utf8",
    );
    assertBranchAvailable(repo, key, task.base, join(effectTemp, "change.patch"), patchSha256);
    const effectDir = join(runDir, "effect");
    if (existsSync(effectDir)) {
      rmSync(effectTemp, { recursive: true, force: true });
      throw new RunnerError("state", "run effect already exists");
    }
    renameSync(effectTemp, effectDir);
    state.effect = {
      patch: "effect/change.patch",
      receipt: "effect/receipt.json",
      patchSha256,
    };
    writeState(runDir, state);
    if (controls.holdAfterEffectMs > 0) await sleep(controls.holdAfterEffectMs);
    cleanupTurnResources(repo, gitDir, key, state);
    cleanupTempFiles(runDir);
    state.status = "completed";
    state.cause = null;
    state.controllerPid = null;
    state.childPid = null;
    state.workspace = null;
    state.workRoot = null;
    writeState(runDir, state);
    terminal = true;
    return successFromState(repo, runDir, state, task, false);
  } catch (error) {
    if (!terminal) {
      const stop = await stopOwnChild(child, exitPromise, runDir);
      if (!stop.stopped) {
        // Keep the run recoverable: the identifiers stay so the next invocation can prove and stop it.
        state.status = "running";
        state.cause = null;
        state.controllerPid = null;
        state.childPid = stop.pid;
        writeState(runDir, state);
        throw new RunnerError("state", `run child process could not be stopped: ${stop.reason}`);
      }
      try {
        cleanupTurnResources(repo, gitDir, key, state);
        cleanupTempFiles(runDir);
        const failure = failedState(error);
        state.status = failure.status;
        state.cause = failure.cause;
        state.controllerPid = null;
        state.childPid = null;
        state.workspace = null;
        state.workRoot = null;
        state.effect = effectFromDisk(runDir);
        writeState(runDir, state);
      } catch {
        terminal = true;
      }
    }
    throw error;
  } finally {
    cancel.dispose();
  }
}
