import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Card, isAllowedPath, parseCard } from "../../core/src/card.ts";
import { parseResult, ResultError, type TaskIdentity } from "../../core/src/result.ts";
import { barrier } from "./barrier.ts";
import { assertBranchAvailable, ensureExisting } from "./branch.ts";
import { RunnerError } from "./errors.ts";
import { readFixtureControls } from "./fake.ts";
import { type RunEffect, type RunState, readState, writeState } from "./state.ts";
import {
  assertTurnRootOwner,
  prepareTurnRoot,
  TURN_ROOT_PREFIX,
  type TurnRoot,
  turnRootFor,
} from "./turn-root.ts";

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

async function waitForDead(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) await sleep(25);
}

interface WorktreeEntry {
  path: string;
}

function samePath(left: string, right: string): boolean {
  return resolve(left) === resolve(right);
}

function registeredWorktrees(repo: string): WorktreeEntry[] {
  return git(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => ({ path: line.slice("worktree ".length).trim() }));
}

/**
 * Remove the worktree entry Git has registered for exactly `path`, and nothing else. A directory that is
 * not registered is left to the caller; no repository-wide prune runs, so an unrelated stale entry stays.
 */
function removeRegisteredWorktree(repo: string, path: string): boolean {
  const registered = registeredWorktrees(repo).some((entry) => samePath(entry.path, path));
  if (!registered) return false;
  git(repo, ["worktree", "remove", "--force", path], "workspace");
  return true;
}

function assertTurnWorkRoot(workRoot: string): void {
  if (!basename(dirname(resolve(workRoot))).startsWith(TURN_ROOT_PREFIX)) {
    throw new RunnerError("state", "run workspace path is invalid");
  }
}

function cleanupWorkspace(repo: string, state: Pick<RunState, "workspace" | "workRoot">): void {
  if (state.workRoot !== null) assertTurnWorkRoot(state.workRoot);
  if (state.workspace !== null) {
    if (
      state.workRoot === null ||
      resolve(state.workspace) !== join(resolve(state.workRoot), "workspace")
    ) {
      throw new RunnerError("state", "run workspace path is invalid");
    }
    if (!removeRegisteredWorktree(repo, state.workspace)) {
      rmSync(state.workspace, { recursive: true, force: true });
    }
  }
  if (state.workRoot !== null) rmSync(state.workRoot, { recursive: true, force: true });
}

/**
 * Turn directories live in the repository's private root and are named `<run-key>-<random>`, so a run finds
 * the directories it owns even when the controller died before persisting the path, and never reaches into
 * another repository's root or another run's key.
 */
function orphanTurnDirs(turnRoot: TurnRoot, key: string, known: string | null): string[] {
  if (!existsSync(turnRoot.root)) return [];
  assertTurnRootOwner(turnRoot);
  return readdirSync(turnRoot.root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${key}-`))
    .map((entry) => join(turnRoot.root, entry.name))
    .filter((path) => known === null || resolve(path) !== resolve(known));
}

function removeOrphanTurns(
  repo: string,
  turnRoot: TurnRoot,
  key: string,
  known: string | null,
): void {
  for (const dir of orphanTurnDirs(turnRoot, key, known)) {
    removeRegisteredWorktree(repo, join(dir, "workspace"));
    rmSync(dir, { recursive: true, force: true });
  }
}

const CHILD_TOKEN_ENV = "PATROL_TURN_TOKEN";

/**
 * Identity of one run's child process. The token is derived from the run directory, so it is reproducible
 * on reopen, unique per run, and carried in the child's environment rather than inferred from `ps`.
 */
function turnToken(runDir: string): string {
  return createHash("sha256")
    .update(`patrol-turn/1\n${resolve(runDir)}`)
    .digest("hex");
}

function processEnvironment(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch {
      return null;
    }
  }
  try {
    return execFileSync("ps", ["-Eww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

/**
 * Ownership must be proven before any signal. An unreadable environment is an explicit failure: reconciling
 * on a guess could leave a live child behind while reporting the run as interrupted.
 */
function ownsRunToken(pid: number, token: string): boolean {
  const environment = processEnvironment(pid);
  if (environment === null) {
    throw new RunnerError("state", "run child process identity cannot be verified");
  }
  const separator = process.platform === "linux" ? "\\0" : "\\s";
  const pattern = new RegExp(`(?:^|[${separator}])${CHILD_TOKEN_ENV}=${token}(?:$|[${separator}])`);
  return pattern.test(environment);
}

/** Cheap prefilter from the process table; ownership is still decided by `ownsRunToken` at the time of use. */
function candidateChildPids(runDir: string): number[] {
  let listing: string;
  try {
    listing = execFileSync("ps", ["-ww", "-eo", "pid=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new RunnerError("state", "run child processes cannot be enumerated");
  }
  const pids: number[] = [];
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const command = match[2] ?? "";
    if (!command.includes("fake-child.ts") || !command.includes(runDir)) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.push(pid);
  }
  return pids;
}

function survivorPids(runDir: string, handled: number | null): number[] {
  const token = turnToken(runDir);
  return candidateChildPids(runDir).filter(
    (pid) => pid !== handled && isProcessAlive(pid) && ownsRunToken(pid, token),
  );
}

async function killRunChildren(runDir: string, handled: number | null): Promise<void> {
  const token = turnToken(runDir);
  for (const pid of candidateChildPids(runDir)) {
    if (pid === handled || !isProcessAlive(pid) || !ownsRunToken(pid, token)) continue;
    signalProcess(pid, "SIGKILL");
    await waitForDead(pid, 3000);
  }
  if (survivorPids(runDir, handled).length > 0) {
    throw new RunnerError("state", "run child process survived SIGKILL");
  }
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
      (entry.name.startsWith("state.json.") && entry.name.endsWith(".tmp"))
    ) {
      rmSync(join(runDir, entry.name), { recursive: true, force: true });
    }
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
  if (error instanceof RunnerError || error instanceof ResultError) {
    return { status: "failed", cause: `${error.code}: ${error.message}` };
  }
  return { status: "failed", cause: "failed: unexpected failure" };
}

async function reconcile(
  repo: string,
  gitDir: string,
  runDir: string,
  state: RunState,
  key: string,
): Promise<RunState> {
  if (
    state.controllerPid !== null &&
    state.controllerPid !== process.pid &&
    isProcessAlive(state.controllerPid)
  ) {
    throw new RunnerError("run", "run is already active");
  }
  const token = turnToken(runDir);
  if (state.childPid !== null && state.childPid !== process.pid && isProcessAlive(state.childPid)) {
    if (!ownsRunToken(state.childPid, token)) {
      throw new RunnerError("state", "run child process identity does not match the run");
    }
    signalProcess(state.childPid, "SIGKILL");
    await waitForDead(state.childPid, 3000);
    if (isProcessAlive(state.childPid)) {
      throw new RunnerError("state", "run child process survived SIGKILL");
    }
  }
  // A child spawned between the spawn and the persistence of its PID still carries the run token.
  await killRunChildren(runDir, state.childPid);
  cleanupWorkspace(repo, state);
  removeOrphanTurns(repo, turnRootFor(gitDir), key, state.workRoot);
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
  const gitDir = resolve(repo, git(repo, ["rev-parse", "--absolute-git-dir"]).trim());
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
      const reconciled = await reconcile(repo, gitDir, runDir, existing, key);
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
  const turnRoot = turnRootFor(gitDir);
  let workRoot: string | null = null;
  let spawnedPid: number | null = null;
  let worktreeAdded = false;
  let terminal = false;
  try {
    // Acquisition happens inside the rollback scope: a failure anywhere below, including the test barrier,
    // releases the directory it already created and the child it already started.
    prepareTurnRoot(turnRoot);
    workRoot = mkdtempSync(join(turnRoot.root, `${key}-`));
    const workspace = join(workRoot, "workspace");
    state.status = "running";
    state.workspace = workspace;
    state.workRoot = workRoot;
    barrier("after-workroot");
    writeState(runDir, state);
    git(repo, ["worktree", "add", "--detach", "--quiet", workspace, card.base], "base");
    worktreeAdded = true;
    const controls = readFixtureControls(workspace);
    const turnPath = join(runDir, "turn.json");
    writeFileSync(
      turnPath,
      JSON.stringify({
        runDir,
        workspace,
        task,
        resultPath: join(runDir, "result.json"),
        errorPath: join(runDir, "error.json"),
        readyPath: join(runDir, "child.ready"),
        identityPath: join(runDir, "child.identity.json"),
      }),
      "utf8",
    );
    const child = spawn(process.execPath, [CHILD_SCRIPT, turnPath], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [CHILD_TOKEN_ENV]: turnToken(runDir) },
    });
    spawnedPid = child.pid ?? null;
    if (spawnedPid === null) throw new RunnerError("result", "fake turn could not start");
    const childPid = spawnedPid;
    const exitPromise = childExitPromise(child);
    barrier("after-spawn");
    state.childPid = childPid;
    writeState(runDir, state);
    barrier("after-child-pid");
    const winner = await Promise.race([
      exitPromise.then((exit) => ({ kind: "exit" as const, exit })),
      cancel.promise.then(() => ({ kind: "cancel" as const })),
    ]);
    if (winner.kind === "cancel" || cancel.cancelled()) {
      const cause = await cancelChild(childPid, exitPromise);
      cleanupWorkspace(repo, state);
      worktreeAdded = false;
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
    cleanupWorkspace(repo, state);
    worktreeAdded = false;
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
    if (spawnedPid !== null && isProcessAlive(spawnedPid)) {
      signalProcess(spawnedPid, "SIGKILL");
      await waitForDead(spawnedPid, 3000);
    }
    if (!terminal) {
      try {
        cleanupWorkspace(repo, state);
        worktreeAdded = false;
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
    if (worktreeAdded) cleanupWorkspace(repo, state);
    if (workRoot !== null) rmSync(workRoot, { recursive: true, force: true });
  }
}
