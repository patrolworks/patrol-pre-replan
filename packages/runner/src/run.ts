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
import {
  type ParsedResult,
  parseResult,
  ResultError,
  type TaskIdentity,
} from "../../core/src/result.ts";
import { HarnessError } from "../../harness/src/errors.ts";
import {
  DEFAULT_EXTERNAL_TIMEOUT_MS,
  type ExecutorKind,
  ExternalExecutorAdapter,
  resolveExecutorKind,
} from "../../harness/src/executor.ts";
import {
  EXTERNAL_CREDENTIAL_ENV,
  LoopbackHttpTransport,
  parseLoopbackUrl,
} from "../../harness/src/http-transport.ts";
import { runPreflight } from "../../harness/src/preflight.ts";
import {
  assertNoPlaceholders,
  loadCanonicalResultText,
  loadReviewPromptTemplate,
  renderPromptTemplate,
} from "../../harness/src/prompt.ts";
import { barrierPoint } from "./barrier.ts";
import { assertBranchAvailable, ensureExisting } from "./branch.ts";
import { RunnerError } from "./errors.ts";
import { readFixtureControls } from "./fake.ts";
import {
  newRunNonce,
  readPhase,
  readTurnProof,
  removePhaseEvidence,
  writePhase,
  writeTurnProof,
} from "./phase.ts";
import { type RunEffect, type RunState, readState, writeState } from "./state.ts";
import { acquireTurnDir, resolveOwnedTurn, type TurnPaths } from "./turn-root.ts";

export interface RunExternalOptions {
  url: string;
  credential: string | null;
  timeoutMs?: number | undefined;
  promptTemplate?: string | undefined;
  exampleText?: string | undefined;
}

export interface RunOptions {
  repo: string;
  card: string;
  executor?: ExecutorKind | undefined;
  external?: RunExternalOptions | undefined;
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

export interface RunReviewed {
  status: "reviewed";
  reused: boolean;
  runKey: string;
  base: string;
  task: TaskIdentity;
  result: ParsedResult;
}

export type RunResult = RunSuccess | RunInterrupted | RunReviewed;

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

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env[EXTERNAL_CREDENTIAL_ENV];
  return env;
}

function consumeCredential(explicit: string | null | undefined): string | null {
  const fromEnv = process.env[EXTERNAL_CREDENTIAL_ENV];
  delete process.env[EXTERNAL_CREDENTIAL_ENV];
  const value = explicit ?? fromEnv;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function inertCancelSignal(): CancelSignal {
  return {
    cancelled: () => false,
    promise: new Promise<"cancel">(() => undefined),
    dispose: () => undefined,
  };
}

function git(cwd: string, args: string[], errorCode = "repo"): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      env: childEnv(),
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

async function waitForDead(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) await sleep(25);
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
  for (const name of ["turn.json", "result.json", "error.json", "child.ready"]) {
    rmSync(join(runDir, name), { force: true });
  }
  if (!existsSync(runDir)) return;
  for (const entry of readdirSync(runDir, { withFileTypes: true })) {
    if (
      entry.name.startsWith(".effect-") ||
      (entry.name.startsWith("state.json.") && entry.name.endsWith(".tmp"))
    ) {
      rmSync(join(runDir, entry.name), { recursive: true, force: true });
    }
  }
}

function ownsChildProcess(pid: number, runDir: string): boolean {
  try {
    const command = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv(),
    }).trim();
    return command.includes("fake-child.ts") && command.includes(runDir);
  } catch {
    return false;
  }
}

/**
 * Terminal evidence is discarded only after the terminal state is written, and its failure never changes that
 * outcome: the state on disk already describes the run, and leftover markers are refused or overwritten next time.
 */
function discardPhaseEvidence(runDir: string): void {
  try {
    removePhaseEvidence(runDir);
  } catch {
    return;
  }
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

async function cancelChild(pid: number, exitPromise: Promise<ChildExit>): Promise<string> {
  signalProcess(pid, "SIGTERM");
  const first = await Promise.race([
    exitPromise.then(() => "exited" as const),
    sleep(CANCEL_GRACE_MS).then(() => "timeout" as const),
  ]);
  if (first === "exited") {
    await waitForDead(pid, 1000);
    if (isProcessAlive(pid))
      throw new RunnerError("cancel", "child process did not exit after TERM");
    return "cancelled: child terminated after TERM";
  }
  signalProcess(pid, "SIGKILL");
  await Promise.race([exitPromise, sleep(KILL_WAIT_MS)]);
  await waitForDead(pid, KILL_WAIT_MS);
  if (isProcessAlive(pid)) throw new RunnerError("cancel", "child process survived SIGKILL");
  return "cancelled: child ignored TERM and was killed";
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
  if (
    error instanceof RunnerError ||
    error instanceof ResultError ||
    error instanceof HarnessError
  ) {
    return { status: "failed", cause: `${error.code}: ${error.message}` };
  }
  return { status: "failed", cause: "failed: unexpected failure" };
}

function reviewedFromState(state: RunState, task: TaskIdentity, reused: boolean): RunReviewed {
  if (state.result === null) throw new RunnerError("state", "reviewed run is missing its result");
  return {
    status: "reviewed",
    reused,
    runKey: state.identity.key,
    base: task.base,
    task,
    result: state.result,
  };
}

interface PreparedExternalConfig {
  url: string;
  credential: string;
  timeoutMs: number;
  promptTemplate: string;
  exampleText: string;
}

function prepareExternalConfig(
  external: RunExternalOptions | undefined,
  credential: string | null,
  task: TaskIdentity,
  card: Card,
): PreparedExternalConfig {
  if (external === undefined) {
    throw new RunnerError("executor", "external executor options are missing");
  }
  const url = parseLoopbackUrl(external.url).toString();
  if (credential === null) {
    throw new RunnerError("executor", "external credential is missing");
  }
  const timeoutMs = external.timeoutMs ?? DEFAULT_EXTERNAL_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RunnerError("executor", "external timeout must be a positive number");
  }
  const promptTemplate = external.promptTemplate ?? loadReviewPromptTemplate();
  const exampleText = external.exampleText ?? loadCanonicalResultText();
  runPreflight({ promptTemplate, exampleText });
  renderPromptTemplate(promptTemplate, { task, brief: card.brief, allow: card.allow }, exampleText);
  return { url, credential, timeoutMs, promptTemplate, exampleText };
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
  if (state.status === "running" && state.childPid === null) {
    // Positive proof of a pre-spawn state only: the phase must be backed by the acquisition proof of this run.
    const proof = readTurnProof(runDir);
    const phase = readPhase(runDir);
    if (proof === null || phase === null) {
      throw new RunnerError(
        "state",
        "run is running without a recorded child PID and without run phase evidence; refusing to reconcile",
      );
    }
    if (proof.runKey !== runKey || phase.runKey !== runKey) {
      throw new RunnerError("state", "run phase evidence does not describe this run");
    }
    if (phase.nonce !== proof.nonce) {
      throw new RunnerError("state", "run phase nonce does not match the run turn proof");
    }
    if (phase.phase === "executor-invoke") {
      throw new RunnerError(
        "state",
        "run phase is executor-invoke: an external executor call may be in flight; refusing to reconcile",
      );
    }
    if (phase.phase === "worktree-invoke") {
      throw new RunnerError(
        "state",
        "run phase is worktree-invoke: a worktree command may be in flight; refusing to reconcile",
      );
    }
    if (phase.phase === "spawn-attempted") {
      throw new RunnerError(
        "state",
        "run is running without a recorded child PID and its phase is spawn-attempted: a child may exist; refusing to reconcile",
      );
    }
  }
  const owned = resolveOwnedTurn(gitDir, runKey, state);
  if (state.childPid !== null && state.childPid !== process.pid && isProcessAlive(state.childPid)) {
    if (!ownsChildProcess(state.childPid, runDir)) {
      throw new RunnerError("state", "run child process cannot be verified");
    }
    signalProcess(state.childPid, "SIGKILL");
    await waitForDead(state.childPid, 3000);
    if (isProcessAlive(state.childPid)) {
      throw new RunnerError("state", "run child process survived SIGKILL");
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
  state.result = null;
  // The cleanup is done; the terminal state is not written yet. The turn proof must still be here, so a second
  // re-opening after a crash at this point can finish instead of refusing forever.
  await barrierPoint("before-terminal-state");
  writeState(runDir, state);
  discardPhaseEvidence(runDir);
  return state;
}

export async function runCard(options: RunOptions): Promise<RunResult> {
  const executorKind = resolveExecutorKind(options.executor);
  const credential = consumeCredential(options.external?.credential);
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
    if (existing.status === "reviewed") {
      discardPhaseEvidence(runDir);
      try {
        cleanupTurnResources(repo, gitDir, key, { workspace: null, workRoot: null });
      } catch {
        // The terminal result is already recorded; leftover cleanup is best effort on reopen.
      }
      return reviewedFromState(existing, task, true);
    }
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

  const externalConfig =
    executorKind === "external"
      ? prepareExternalConfig(options.external, credential, task, card)
      : null;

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
    result: null,
  };
  writeState(runDir, state);
  const cancel = executorKind === "fake" ? createCancelSignal() : inertCancelSignal();
  let terminal = false;
  try {
    const turn = acquireTurnDir(gitDir, key);
    const nonce = newRunNonce();
    writeTurnProof(runDir, key, nonce);
    const workspace = turn.workspace;
    await barrierPoint("before-work-root");
    state.status = "running";
    state.workspace = executorKind === "external" ? null : workspace;
    state.workRoot = turn.turnDir;
    writeState(runDir, state);
    if (executorKind === "external") {
      if (externalConfig === null) {
        throw new RunnerError("executor", "external executor options are missing");
      }
      await barrierPoint("before-executor-invoke");
      writePhase(runDir, { runKey: key, nonce, phase: "executor-invoke" });
      await barrierPoint("after-executor-invoke");
      const transport = new LoopbackHttpTransport({
        url: externalConfig.url,
        credential: externalConfig.credential,
      });
      const adapter = new ExternalExecutorAdapter(transport, {
        timeoutMs: externalConfig.timeoutMs,
        promptTemplate: externalConfig.promptTemplate,
        exampleText: externalConfig.exampleText,
      });
      const output = await adapter.execute({
        workspace,
        task,
        brief: card.brief,
        allow: card.allow,
      });
      let serialized: string;
      try {
        serialized = JSON.stringify(output.result) ?? "";
      } catch {
        throw new RunnerError("result", "external result is not valid JSON");
      }
      if (serialized.includes(externalConfig.credential)) {
        throw new HarnessError("executor", "external response rejected");
      }
      assertNoPlaceholders(serialized, "result");
      const parsed = parseResult(task, output.result);
      if (JSON.stringify(parsed).includes(externalConfig.credential)) {
        throw new HarnessError("executor", "external response rejected");
      }
      await barrierPoint("after-executor-response");
      state.status = "reviewed";
      state.cause = null;
      state.controllerPid = null;
      state.childPid = null;
      state.workspace = null;
      state.workRoot = null;
      state.effect = null;
      state.result = parsed;
      writeState(runDir, state);
      terminal = true;
      discardPhaseEvidence(runDir);
      try {
        cleanupTurnResources(repo, gitDir, key, { workspace: null, workRoot: null });
      } catch {
        // The terminal state is already persisted; a reopen retries leftover cleanup.
      }
      cancel.dispose();
      return reviewedFromState(state, task, false);
    }
    writePhase(runDir, { runKey: key, nonce, phase: "worktree-pre" });
    await barrierPoint("after-worktree-pre");
    writePhase(runDir, { runKey: key, nonce, phase: "worktree-invoke" });
    git(repo, ["worktree", "add", "--detach", "--quiet", workspace, card.base], "base");
    writePhase(runDir, { runKey: key, nonce, phase: "worktree-done" });
    await barrierPoint("after-worktree-done");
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
    writePhase(runDir, { runKey: key, nonce, phase: "spawn-attempted" });
    const child = spawn(process.execPath, [CHILD_SCRIPT, turnPath], {
      detached: true,
      stdio: "ignore",
      env: childEnv(),
    });
    const childPid = child.pid;
    if (childPid === undefined) throw new RunnerError("result", "fake turn could not start");
    await barrierPoint("after-spawn-before-child-pid");
    state.childPid = childPid;
    writeState(runDir, state);
    const exitPromise = childExitPromise(child);
    const winner = await Promise.race([
      exitPromise.then((exit) => ({ kind: "exit" as const, exit })),
      cancel.promise.then(() => ({ kind: "cancel" as const })),
    ]);
    if (winner.kind === "cancel" || cancel.cancelled()) {
      const cause = await cancelChild(childPid, exitPromise);
      cleanupTurnResources(repo, gitDir, key, state);
      cleanupTempFiles(runDir);
      state.status = "interrupted";
      state.cause = cause;
      state.controllerPid = null;
      state.childPid = null;
      state.workspace = null;
      state.workRoot = null;
      state.effect = effectFromDisk(runDir);
      writeState(runDir, state);
      terminal = true;
      discardPhaseEvidence(runDir);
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
    discardPhaseEvidence(runDir);
    return successFromState(repo, runDir, state, task, false);
  } catch (error) {
    if (!terminal) {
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
        state.result = null;
        writeState(runDir, state);
        discardPhaseEvidence(runDir);
      } catch {
        terminal = true;
      }
    }
    throw error;
  } finally {
    cancel.dispose();
  }
}
