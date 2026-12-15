import { expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "../..");
const cliPath = join(repoRoot, "apps/cli/src/main.ts");

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function git(
  cwd: string,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: gitEnv(),
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function mustGit(cwd: string, args: string[]): string {
  const result = git(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

interface FixtureOptions {
  fake?: unknown;
  brief?: string;
  allow?: string[];
}

interface Fixture {
  root: string;
  repo: string;
  card: string;
  base: string;
  cleanup: () => void;
}

function writeCard(path: string, base: string, allow: string[], brief: string): void {
  writeFileSync(
    path,
    [
      "---",
      `base: ${base}`,
      "allow:",
      ...allow.map((entry) => `  - ${entry}`),
      "---",
      brief,
      "",
    ].join("\n"),
    "utf8",
  );
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "patrol-p2-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  mustGit(repo, ["init", "-q"]);
  mustGit(repo, ["config", "user.name", "Patrol Test"]);
  mustGit(repo, ["config", "user.email", "patrol-test@example.invalid"]);
  writeFileSync(join(repo, "README.md"), "# Fixture\n", "utf8");
  if (options.fake !== undefined) {
    mkdirSync(join(repo, ".patrol"));
    writeFileSync(
      join(repo, ".patrol", "fake.json"),
      `${JSON.stringify(options.fake, null, 2)}\n`,
      "utf8",
    );
  }
  mustGit(repo, ["add", "-A"]);
  mustGit(repo, ["commit", "-q", "-m", "fixture base"]);
  const base = mustGit(repo, ["rev-parse", "HEAD"]).trim();
  const card = join(root, "card.md");
  writeCard(
    card,
    base,
    options.allow ?? ["patrol-note.md"],
    options.brief ?? "Add a deterministic note.",
  );
  return { root, repo, card, base, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runCliSync(args: string[]): ProcessResult {
  const result = spawnSync("bun", [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 12000,
  });
  return {
    code: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function startCli(args: string[]): { child: ChildProcess; done: Promise<ProcessResult> } {
  const child = spawn("bun", [cliPath, ...args], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = new Promise<ProcessResult>((resolveDone) => {
    child.once("close", (code, signal) => {
      resolveDone({ code, signal, stdout, stderr });
    });
  });
  return { child, done };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function waitFor(predicate: () => boolean, label: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function forceKill(pid: number): void {
  if (!isAlive(pid)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
  }
}

function field(output: string, name: string): string {
  const line = output.split("\n").find((entry) => entry.startsWith(`${name}: `));
  if (line === undefined) throw new Error(`missing field: ${name}`);
  return line.slice(name.length + 2).trim();
}

interface StateView {
  schema: string;
  identity: {
    key: string;
    base: string;
    task: { id: string; base: string; candidate: string };
  };
  status: string;
  cause: string | null;
  controllerPid: number | null;
  childPid: number | null;
  workspace: string | null;
  workRoot: string | null;
  effect: { patch: string; receipt: string; patchSha256: string } | null;
}

function runsRoot(fixture: Fixture): string {
  return join(fixture.repo, ".git", "patrol", "runs");
}

function runDirs(fixture: Fixture): string[] {
  const root = runsRoot(fixture);
  if (!existsSync(root)) return [];
  return readdirSync(root).sort();
}

function readState(runDir: string): StateView {
  return JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as StateView;
}

function readStateIfAny(runDir: string): StateView | null {
  const file = join(runDir, "state.json");
  if (!existsSync(file)) return null;
  try {
    return readState(runDir);
  } catch {
    return null;
  }
}

function countFiles(root: string, name: string): number {
  if (!existsSync(root)) return 0;
  let count = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) count += countFiles(path, name);
    else if (entry.name === name) count += 1;
  }
  return count;
}

function worktreeCount(repo: string): number {
  return mustGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
}

function cleanupProcesses(result: {
  controller?: ChildProcess | undefined;
  childPid?: number | undefined;
}): void {
  if (result.controller !== undefined && isAlive(result.controller.pid ?? -1)) {
    result.controller.kill("SIGKILL");
  }
  if (result.childPid !== undefined) forceKill(result.childPid);
}

test("a completed run persists its identity and a second invocation reuses the single effect", () => {
  const fixture = makeFixture();
  try {
    const first = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(field(first.stdout, "status")).toBe("ok");
    expect(field(first.stdout, "reused")).toBe("false");
    const runKey = field(first.stdout, "run");
    const patchPath = field(first.stdout, "patch");
    const receiptPath = field(first.stdout, "receipt");
    expect(runDirs(fixture)).toEqual([runKey]);
    const runDir = join(runsRoot(fixture), runKey);
    const state = readState(runDir);
    expect(state.schema).toBe("run/1");
    expect(state.identity.key).toBe(runKey);
    expect(state.identity.base).toBe(fixture.base);
    expect(state.status).toBe("completed");
    expect(state.effect).not.toBeNull();
    const patch = readFileSync(patchPath, "utf8");
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
      schema: string;
      run: string;
      patch: { sha256: string };
    };
    expect(receipt.schema).toBe("receipt/1");
    expect(receipt.run).toBe(runKey);
    expect(receipt.patch.sha256).toBe(createHash("sha256").update(patch).digest("hex"));
    expect(readdirSync(join(runDir, "effect")).sort()).toEqual([
      "change.patch",
      "evidence.json",
      "receipt.json",
    ]);
    const patchMtime = statSync(patchPath).mtimeMs;

    sleepSync(60);
    const second = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(second.code).toBe(0);
    expect(field(second.stdout, "status")).toBe("ok");
    expect(field(second.stdout, "reused")).toBe("true");
    expect(field(second.stdout, "run")).toBe(runKey);
    expect(field(second.stdout, "patch")).toBe(patchPath);
    expect(field(second.stdout, "receipt")).toBe(receiptPath);
    expect(runDirs(fixture)).toEqual([runKey]);
    expect(readFileSync(patchPath, "utf8")).toBe(patch);
    expect(statSync(patchPath).mtimeMs).toBe(patchMtime);
    expect(countFiles(runsRoot(fixture), "change.patch")).toBe(1);
    expect(readState(runDir).status).toBe("completed");
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    fixture.cleanup();
  }
});

test("controlled cancellation escalates TERM to KILL, interrupts the run and leaves no child or workspace", async () => {
  const fixture = makeFixture({ fake: { delayMs: 5000, ignoreTerm: true } });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    const running = startCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    controller = running.child;
    const runKey = (await waitForRunDir(fixture)).key;
    const runDir = join(runsRoot(fixture), runKey);
    await waitFor(() => {
      const state = readStateIfAny(runDir);
      return (
        state !== null &&
        state.status === "running" &&
        state.childPid !== null &&
        isAlive(state.childPid) &&
        existsSync(join(runDir, "child.ready"))
      );
    }, "running child");
    const runningState = readState(runDir);
    childPid = runningState.childPid ?? undefined;
    expect(runningState.identity.key).toBe(runKey);
    expect(runningState.effect).toBeNull();
    expect(runningState.workspace).not.toBeNull();
    expect(existsSync(runningState.workspace as string)).toBe(true);

    controller.kill("SIGTERM");
    const result = await withTimeout(running.done, 12000, "cancel output");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(field(result.stdout, "status")).toBe("interrupted");
    const cause = field(result.stdout, "cause");
    expect(cause).toContain("TERM");
    expect(cause).toContain("killed");
    expect(result.stdout).not.toContain("patch:");
    expect(result.stdout).not.toContain("receipt:");

    const state = readState(runDir);
    expect(state.status).toBe("interrupted");
    expect(state.cause).toContain("killed");
    expect(state.childPid).toBeNull();
    expect(state.workspace).toBeNull();
    expect(state.effect).toBeNull();
    expect(isAlive(childPid as number)).toBe(false);
    expect(existsSync(runningState.workspace as string)).toBe(false);
    expect(existsSync(runningState.workRoot as string)).toBe(false);
    expect(existsSync(join(runDir, "child.ready"))).toBe(false);
    expect(existsSync(join(runDir, "result.json"))).toBe(false);
    expect(existsSync(join(runDir, "turn.json"))).toBe(false);
    expect(existsSync(join(runDir, "effect"))).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");

    const reopened = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(reopened.code).toBe(1);
    expect(field(reopened.stdout, "status")).toBe("interrupted");
    expect(field(reopened.stdout, "cause")).toBe(cause);
    expect(readState(runDir).status).toBe("interrupted");
    expect(runDirs(fixture)).toHaveLength(1);
  } finally {
    cleanupProcesses({ controller, childPid });
    fixture.cleanup();
  }
});

test("hard kill of the controller leaves an orphan child and workspace; reopening the same run reconciles them", async () => {
  const fixture = makeFixture({ fake: { delayMs: 5000 } });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    const running = startCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    controller = running.child;
    const runKey = (await waitForRunDir(fixture)).key;
    const runDir = join(runsRoot(fixture), runKey);
    await waitFor(() => {
      const state = readStateIfAny(runDir);
      return (
        state !== null &&
        state.status === "running" &&
        state.childPid !== null &&
        isAlive(state.childPid) &&
        existsSync(join(runDir, "child.ready"))
      );
    }, "running child before hard kill");
    const before = readState(runDir);
    childPid = before.childPid ?? undefined;
    expect(before.identity.key).toBe(runKey);
    expect(before.effect).toBeNull();
    expect(existsSync(before.workspace as string)).toBe(true);

    controller.kill("SIGKILL");
    await withTimeout(running.done, 5000, "controller hard kill");
    controller = undefined;
    expect(isAlive(childPid as number)).toBe(true);
    expect(existsSync(before.workspace as string)).toBe(true);
    expect(readState(runDir).status).toBe("running");

    const reopened = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("interrupted");
    expect(field(reopened.stdout, "cause")).toContain("controller died");
    expect(reopened.stdout).not.toContain("patch:");
    expect(reopened.stdout).not.toContain("receipt:");

    const state = readState(runDir);
    expect(state.status).toBe("interrupted");
    expect(state.cause).toContain("controller died");
    expect(state.childPid).toBeNull();
    expect(state.workspace).toBeNull();
    expect(state.effect).toBeNull();
    expect(isAlive(childPid as number)).toBe(false);
    expect(existsSync(before.workspace as string)).toBe(false);
    expect(existsSync(before.workRoot as string)).toBe(false);
    expect(existsSync(join(runDir, "child.ready"))).toBe(false);
    expect(existsSync(join(runDir, "turn.json"))).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");

    const again = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(again.code).toBe(1);
    expect(field(again.stdout, "status")).toBe("interrupted");
    expect(field(again.stdout, "cause")).toBe(state.cause ?? "");
    expect(runDirs(fixture)).toHaveLength(1);
    expect(isAlive(childPid as number)).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    cleanupProcesses({ controller, childPid });
    fixture.cleanup();
  }
});

test("hard kill after the effect keeps the effect once and reopening the same run reports interrupted", async () => {
  const fixture = makeFixture({ fake: { holdAfterEffectMs: 5000 } });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    const running = startCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    controller = running.child;
    const runKey = (await waitForRunDir(fixture)).key;
    const runDir = join(runsRoot(fixture), runKey);
    const canonicalRunDir = realpathSync(runDir);
    const patchPath = join(canonicalRunDir, "effect", "change.patch");
    const receiptPath = join(canonicalRunDir, "effect", "receipt.json");
    await waitFor(() => {
      const state = readStateIfAny(runDir);
      return (
        state !== null &&
        state.status === "running" &&
        state.effect !== null &&
        existsSync(patchPath) &&
        existsSync(receiptPath)
      );
    }, "effect written before completion");
    const before = readState(runDir);
    childPid = before.childPid ?? undefined;
    expect(existsSync(before.workspace as string)).toBe(true);
    expect(
      git(fixture.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/patrol/${runKey}`]).status,
    ).not.toBe(0);
    expect(existsSync(join(runDir, "effect", "evidence.json"))).toBe(false);
    const patch = readFileSync(patchPath, "utf8");
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
      run: string;
      patch: { sha256: string };
    };
    expect(receipt.run).toBe(runKey);
    expect(receipt.patch.sha256).toBe(createHash("sha256").update(patch).digest("hex"));
    const patchMtime = statSync(patchPath).mtimeMs;

    controller.kill("SIGKILL");
    await withTimeout(running.done, 5000, "controller hard kill after effect");
    controller = undefined;
    expect(existsSync(before.workspace as string)).toBe(true);
    expect(countFiles(runsRoot(fixture), "change.patch")).toBe(1);

    const reopened = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("interrupted");
    expect(field(reopened.stdout, "cause")).toContain("controller died");
    expect(field(reopened.stdout, "patch")).toBe(patchPath);
    expect(field(reopened.stdout, "receipt")).toBe(receiptPath);

    const state = readState(runDir);
    expect(state.status).toBe("interrupted");
    expect(state.childPid).toBeNull();
    expect(state.workspace).toBeNull();
    expect(state.effect).not.toBeNull();
    expect(isAlive(childPid as number)).toBe(false);
    expect(existsSync(before.workspace as string)).toBe(false);
    expect(existsSync(before.workRoot as string)).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(readFileSync(patchPath, "utf8")).toBe(patch);
    expect(countFiles(runsRoot(fixture), "change.patch")).toBe(1);
    expect(countFiles(runsRoot(fixture), "receipt.json")).toBe(1);
    expect(
      git(fixture.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/patrol/${runKey}`]).status,
    ).not.toBe(0);
    expect(existsSync(join(runDir, "effect", "evidence.json"))).toBe(false);

    sleepSync(60);
    const again = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(again.code).toBe(1);
    expect(field(again.stdout, "status")).toBe("interrupted");
    expect(field(again.stdout, "patch")).toBe(patchPath);
    expect(field(again.stdout, "receipt")).toBe(receiptPath);
    expect(readFileSync(patchPath, "utf8")).toBe(patch);
    expect(statSync(patchPath).mtimeMs).toBe(patchMtime);
    expect(countFiles(runsRoot(fixture), "change.patch")).toBe(1);
    expect(runDirs(fixture)).toEqual([runKey]);
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    cleanupProcesses({ controller, childPid });
    fixture.cleanup();
  }
});

test("a distinct card in the same repo still runs after an interrupted run", async () => {
  const fixture = makeFixture({ fake: { delayMs: 600 } });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    const running = startCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    controller = running.child;
    const firstRunKey = (await waitForRunDir(fixture)).key;
    const firstRunDir = join(runsRoot(fixture), firstRunKey);
    await waitFor(() => {
      const state = readStateIfAny(firstRunDir);
      return (
        state !== null &&
        state.status === "running" &&
        state.childPid !== null &&
        isAlive(state.childPid) &&
        existsSync(join(firstRunDir, "child.ready"))
      );
    }, "first card running");
    const firstState = readState(firstRunDir);
    childPid = firstState.childPid ?? undefined;
    controller.kill("SIGKILL");
    await withTimeout(running.done, 5000, "first controller hard kill");
    controller = undefined;
    const interrupted = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(interrupted.code).toBe(1);
    expect(field(interrupted.stdout, "status")).toBe("interrupted");
    expect(readState(firstRunDir).status).toBe("interrupted");
    expect(isAlive(childPid as number)).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);

    const secondCard = join(fixture.root, "second-card.md");
    writeCard(secondCard, fixture.base, ["patrol-note.md"], "Add a second deterministic note.");
    const second = runCliSync(["run", "--repo", fixture.repo, "--card", secondCard]);
    expect(second.code).toBe(0);
    expect(second.stderr).toBe("");
    expect(field(second.stdout, "status")).toBe("ok");
    const secondRunKey = field(second.stdout, "run");
    expect(secondRunKey).not.toBe(firstRunKey);
    expect(runDirs(fixture)).toEqual([firstRunKey, secondRunKey].sort());
    expect(readState(join(runsRoot(fixture), secondRunKey)).status).toBe("completed");
    expect(existsSync(field(second.stdout, "patch"))).toBe(true);
    expect(existsSync(field(second.stdout, "receipt"))).toBe(true);
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    cleanupProcesses({ controller, childPid });
    fixture.cleanup();
  }
});

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function waitForRunDir(fixture: Fixture): Promise<{ key: string }> {
  await waitFor(() => {
    const dirs = runDirs(fixture);
    return dirs.length > 0 && existsSync(join(runsRoot(fixture), dirs[0] as string, "state.json"));
  }, "run state directory");
  const dirs = runDirs(fixture);
  if (dirs.length !== 1) throw new Error(`expected one run directory, found ${dirs.length}`);
  return { key: dirs[0] as string };
}
