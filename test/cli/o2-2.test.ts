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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "../..");
const cliPath = join(repoRoot, "apps/cli/src/main.ts");
const BARRIER_ENV = "PATROL_BARRIER_DIR";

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
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv() });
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

interface Fixture {
  root: string;
  repo: string;
  card: string;
  barrierDir: string;
  base: string;
  cleanup: () => void;
}

function initRepo(repo: string, fake?: unknown): string {
  mkdirSync(repo);
  mustGit(repo, ["init", "-q"]);
  mustGit(repo, ["config", "user.name", "Patrol Test"]);
  mustGit(repo, ["config", "user.email", "patrol-test@example.invalid"]);
  writeFileSync(join(repo, "README.md"), "# Fixture\n", "utf8");
  if (fake !== undefined) {
    mkdirSync(join(repo, ".patrol"));
    writeFileSync(join(repo, ".patrol", "fake.json"), `${JSON.stringify(fake, null, 2)}\n`, "utf8");
  }
  mustGit(repo, ["add", "-A"]);
  mustGit(repo, ["commit", "-q", "-m", "fixture base"]);
  return mustGit(repo, ["rev-parse", "HEAD"]).trim();
}

function makeFixture(fake?: unknown, allow: string[] = []): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "patrol-o22-")));
  const repo = join(root, "repo");
  const base = initRepo(repo, fake);
  const card = join(root, "card.md");
  const paths = allow.length > 0 ? allow : ["patrol-note.md"];
  writeFileSync(
    card,
    [
      "---",
      `base: ${base}`,
      "allow:",
      ...paths.map((entry) => `  - ${entry}`),
      "---",
      "Add a deterministic note.",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    root,
    repo,
    card,
    barrierDir: join(root, "barriers"),
    base,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(
  fixture: Fixture,
  options: { card?: string; env?: NodeJS.ProcessEnv } = {},
): ProcessResult {
  const result = spawnSync(
    "bun",
    [cliPath, "run", "--repo", fixture.repo, "--card", options.card ?? fixture.card],
    { cwd: repoRoot, encoding: "utf8", env: { ...process.env, [BARRIER_ENV]: "", ...options.env } },
  );
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function startCli(
  fixture: Fixture,
  hold: string,
  env: NodeJS.ProcessEnv = {},
): { child: ChildProcess; done: Promise<ProcessResult> } {
  mkdirSync(fixture.barrierDir, { recursive: true });
  writeFileSync(join(fixture.barrierDir, `${hold}.hold`), "", "utf8");
  const child = spawn("bun", [cliPath, "run", "--repo", fixture.repo, "--card", fixture.card], {
    cwd: repoRoot,
    env: { ...process.env, [BARRIER_ENV]: fixture.barrierDir, ...env },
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
  const done = new Promise<ProcessResult>((resolve) => {
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, ms = 20000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(20);
  }
}

function runsRoot(fixture: Fixture): string {
  return join(fixture.repo, ".git", "patrol", "runs");
}

function runKeys(fixture: Fixture): string[] {
  if (!existsSync(runsRoot(fixture))) return [];
  return readdirSync(runsRoot(fixture)).sort();
}

interface StateView {
  status: string;
  cause: string | null;
  controllerPid: number | null;
  childPid: number | null;
  workspace: string | null;
  workRoot: string | null;
  effect: unknown;
}

function readState(runDir: string): StateView {
  return JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as StateView;
}

/** Same derivation the runner uses: the private root is bound to this repository's git directory. */
function turnRootPath(repo: string): string {
  const gitDir = realpathSync(mustGit(repo, ["rev-parse", "--absolute-git-dir"]).trim());
  const id = createHash("sha256").update(gitDir).digest("hex").slice(0, 16);
  return join(realpathSync(tmpdir()), `patrol-turn-${id}`);
}

function turnToken(runDir: string): string {
  return createHash("sha256").update(`patrol-turn/1\n${runDir}`).digest("hex");
}

function turnDirs(repo: string, key: string): string[] {
  const root = turnRootPath(repo);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => name.startsWith(`${key}-`))
    .sort();
}

function worktreePaths(repo: string): string[] {
  return mustGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
}

interface ChildIdentity {
  schema: string;
  pid: number;
  runDir: string;
  token: string;
}

function readIdentity(runDir: string): ChildIdentity | null {
  const file = join(runDir, "child.identity.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as ChildIdentity;
}

/** A zombie still answers signal 0, so liveness is read from the process state instead. */
function isAlive(pid: number): boolean {
  const result = spawnSync("ps", ["-p", String(pid), "-o", "state="], { encoding: "utf8" });
  const state = (result.stdout ?? "").trim();
  return state !== "" && !state.startsWith("Z");
}

/** Independent evidence of who a process is: its own environment, not the process-table heuristic. */
function environmentOf(pid: number): string {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch {
      return "";
    }
  }
  const result = spawnSync("ps", ["-Eww", "-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  });
  return result.stdout ?? "";
}

function carriesToken(pid: number, token: string): boolean {
  return environmentOf(pid).includes(`PATROL_TURN_TOKEN=${token}`);
}

function killNow(pid: number | null): void {
  if (pid === null || !isAlive(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

async function killAtBarrier(
  fixture: Fixture,
  running: { child: ChildProcess; done: Promise<ProcessResult> },
  name: string,
): Promise<{ key: string; runDir: string }> {
  await waitFor(() => existsSync(join(fixture.barrierDir, `${name}.ready`)), `barrier ${name}`);
  await waitFor(() => runKeys(fixture).length === 1, "run directory");
  const key = runKeys(fixture)[0] as string;
  const runDir = join(runsRoot(fixture), key);
  running.child.kill("SIGKILL");
  await running.done;
  return { key, runDir };
}

function expectNoEffect(runDir: string): void {
  expect(existsSync(join(runDir, "effect"))).toBe(false);
  expect(readState(runDir).effect).toBeNull();
}

test("a hard kill before the workspace path is persisted leaves no directory behind", async () => {
  const fixture = makeFixture();
  let running: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  try {
    running = startCli(fixture, "after-workroot");
    const { key, runDir } = await killAtBarrier(fixture, running, "after-workroot");
    const killed = readState(runDir);
    expect(killed.status).toBe("prepared");
    expect(killed.workRoot).toBeNull();
    expect(killed.childPid).toBeNull();
    expect(turnDirs(fixture.repo, key)).toHaveLength(1);

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(reopened.stdout).toContain("status: interrupted");
    expect(reopened.stdout).toContain("interrupted: controller died before completion");
    const state = readState(runDir);
    expect(state.status).toBe("interrupted");
    expect(state.workRoot).toBeNull();
    expect(turnDirs(fixture.repo, key)).toEqual([]);
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    expect(runKeys(fixture)).toEqual([key]);
    expectNoEffect(runDir);

    const again = runCli(fixture);
    expect(again.code).toBe(1);
    expect(again.stdout).toContain("status: interrupted");
    expect(readState(runDir).status).toBe("interrupted");
    expect(runKeys(fixture)).toEqual([key]);
    expect(turnDirs(fixture.repo, key)).toEqual([]);
    expectNoEffect(runDir);
  } finally {
    running?.child.kill("SIGKILL");
    fixture.cleanup();
  }
}, 30000);

test("a hard kill after the child starts but before its PID is persisted kills that child", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let running: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  let childPid: number | null = null;
  try {
    running = startCli(fixture, "after-spawn");
    const { key, runDir } = await killAtBarrier(fixture, running, "after-spawn");
    const killed = readState(runDir);
    expect(killed.status).toBe("running");
    expect(killed.childPid).toBeNull();
    expect(killed.workRoot).not.toBeNull();
    await waitFor(() => readIdentity(runDir) !== null, "child identity");
    const identity = readIdentity(runDir) as ChildIdentity;
    childPid = identity.pid;
    expect(identity.runDir).toBe(runDir);
    expect(isAlive(childPid)).toBe(true);
    expect(carriesToken(childPid, identity.token)).toBe(true);
    expect(worktreePaths(fixture.repo)).toHaveLength(2);

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(reopened.stdout).toContain("status: interrupted");
    expect(isAlive(childPid)).toBe(false);
    expect(existsSync(join(runDir, "child.ready"))).toBe(false);
    expect(existsSync(join(runDir, "child.identity.json"))).toBe(false);
    const state = readState(runDir);
    expect(state.status).toBe("interrupted");
    expect(state.childPid).toBeNull();
    expect(state.workRoot).toBeNull();
    expect(turnDirs(fixture.repo, key)).toEqual([]);
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    expect(runKeys(fixture)).toEqual([key]);
    expectNoEffect(runDir);

    const again = runCli(fixture);
    expect(again.code).toBe(1);
    expect(again.stdout).toContain("status: interrupted");
    expect(runKeys(fixture)).toEqual([key]);
    expect(isAlive(childPid)).toBe(false);
    expectNoEffect(runDir);
  } finally {
    killNow(childPid);
    running?.child.kill("SIGKILL");
    fixture.cleanup();
  }
}, 30000);

test("two checkouts of the same card have the same run key and never delete each other's turn directory", async () => {
  const first = makeFixture();
  const secondRoot = realpathSync(mkdtempSync(join(tmpdir(), "patrol-o22-b-")));
  const secondRepo = join(secondRoot, "repo");
  let runningFirst: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  let runningSecond: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  try {
    mustGit(first.root, ["clone", "-q", first.repo, secondRepo]);
    const second: Fixture = {
      ...first,
      root: secondRoot,
      repo: secondRepo,
      barrierDir: join(secondRoot, "barriers"),
    };
    expect(mustGit(secondRepo, ["rev-parse", "HEAD"]).trim()).toBe(first.base);

    runningFirst = startCli(first, "after-workroot");
    const one = await killAtBarrier(first, runningFirst, "after-workroot");
    runningSecond = startCli(second, "after-workroot");
    const two = await killAtBarrier(second, runningSecond, "after-workroot");
    expect(two.key).toBe(one.key);
    expect(turnDirs(first.repo, one.key)).toHaveLength(1);
    expect(turnDirs(second.repo, two.key)).toHaveLength(1);
    expect(turnRootPath(first.repo)).not.toBe(turnRootPath(second.repo));

    const reopened = runCli(first);
    expect(reopened.code).toBe(1);
    expect(readState(one.runDir).status).toBe("interrupted");
    expect(turnDirs(first.repo, one.key)).toEqual([]);
    expect(turnDirs(second.repo, two.key)).toHaveLength(1);
    expect(readState(two.runDir).status).toBe("prepared");
  } finally {
    runningFirst?.child.kill("SIGKILL");
    runningSecond?.child.kill("SIGKILL");
    first.cleanup();
    rmSync(secondRoot, { recursive: true, force: true });
  }
}, 30000);

test("a neighbour process of another run survives the recovery", async () => {
  const first = makeFixture({ delayMs: 20000 });
  const secondRoot = realpathSync(mkdtempSync(join(tmpdir(), "patrol-o22-c-")));
  const secondRepo = join(secondRoot, "repo");
  let runningFirst: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  let runningSecond: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  let neighbourPid: number | null = null;
  try {
    mustGit(first.root, ["clone", "-q", first.repo, secondRepo]);
    const second: Fixture = {
      ...first,
      root: secondRoot,
      repo: secondRepo,
      barrierDir: join(secondRoot, "barriers"),
    };
    runningFirst = startCli(first, "after-spawn");
    const one = await killAtBarrier(first, runningFirst, "after-spawn");
    runningSecond = startCli(second, "after-spawn");
    const two = await killAtBarrier(second, runningSecond, "after-spawn");
    await waitFor(() => readIdentity(one.runDir) !== null, "own child identity");
    await waitFor(() => readIdentity(two.runDir) !== null, "neighbour child identity");
    const own = readIdentity(one.runDir) as ChildIdentity;
    const neighbour = readIdentity(two.runDir) as ChildIdentity;
    neighbourPid = neighbour.pid;
    expect(neighbour.pid).not.toBe(own.pid);
    expect(isAlive(neighbour.pid)).toBe(true);

    const reopened = runCli(first);
    expect(reopened.code).toBe(1);
    expect(isAlive(own.pid)).toBe(false);
    expect(isAlive(neighbour.pid)).toBe(true);
    expect(carriesToken(neighbour.pid, neighbour.token)).toBe(true);
    expect(readState(one.runDir).status).toBe("interrupted");
  } finally {
    killNow(neighbourPid);
    runningFirst?.child.kill("SIGKILL");
    runningSecond?.child.kill("SIGKILL");
    first.cleanup();
    rmSync(secondRoot, { recursive: true, force: true });
  }
}, 30000);

test("a process that only looks like a run child is not killed", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let running: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  let decoy: ChildProcess | undefined;
  try {
    running = startCli(fixture, "after-spawn");
    const { runDir } = await killAtBarrier(fixture, running, "after-spawn");
    const childScript = join(repoRoot, "packages/runner/src/fake-child.ts");
    decoy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)", childScript, runDir], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, PATROL_TURN_TOKEN: "not-this-run" },
    });
    const decoyPid = decoy.pid as number;
    expect(carriesToken(decoyPid, "not-this-run")).toBe(true);
    expect(environmentOf(decoyPid)).not.toContain(turnToken(runDir));

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(readState(runDir).status).toBe("interrupted");
    expect(isAlive(decoyPid)).toBe(true);
  } finally {
    killNow((decoy?.pid as number | undefined) ?? null);
    running?.child.kill("SIGKILL");
    fixture.cleanup();
  }
}, 30000);

test("an unrelated stale worktree entry is not pruned by the recovery", async () => {
  const fixture = makeFixture();
  const foreign = join(fixture.root, "foreign-worktree");
  let running: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  try {
    mustGit(fixture.repo, ["worktree", "add", "--detach", "-q", foreign, fixture.base]);
    rmSync(foreign, { recursive: true, force: true });
    expect(worktreePaths(fixture.repo)).toContain(foreign);

    running = startCli(fixture, "after-workroot");
    const { key, runDir } = await killAtBarrier(fixture, running, "after-workroot");
    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(readState(runDir).status).toBe("interrupted");
    expect(turnDirs(fixture.repo, key)).toEqual([]);
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo, foreign]);
  } finally {
    running?.child.kill("SIGKILL");
    fixture.cleanup();
  }
}, 30000);

test("a process table that cannot be read stops the recovery with an explicit error", async () => {
  const fixture = makeFixture();
  let running: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  try {
    running = startCli(fixture, "after-workroot");
    const { key, runDir } = await killAtBarrier(fixture, running, "after-workroot");
    const stub = join(fixture.root, "stub");
    mkdirSync(stub);
    writeFileSync(join(stub, "ps"), "#!/bin/sh\nexit 1\n", { encoding: "utf8", mode: 0o755 });
    const reopened = runCli(fixture, {
      env: { PATH: `${stub}:${process.env.PATH ?? ""}` },
    });
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    const state = readState(runDir);
    expect(state.status).toBe("prepared");
    expect(turnDirs(fixture.repo, key)).toHaveLength(1);
  } finally {
    running?.child.kill("SIGKILL");
    fixture.cleanup();
  }
}, 30000);

test("a barrier failure before the worktree rolls the acquired directory back", async () => {
  const fixture = makeFixture();
  writeFileSync(fixture.barrierDir, "not a directory\n", "utf8");
  try {
    const result = runCli(fixture, { env: { [BARRIER_ENV]: fixture.barrierDir } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: internal:");
    const keys = runKeys(fixture);
    expect(keys).toHaveLength(1);
    const state = readState(join(runsRoot(fixture), keys[0] as string));
    expect(state.status).toBe("failed");
    expect(state.workRoot).toBeNull();
    expect(turnDirs(fixture.repo, keys[0] as string)).toEqual([]);
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    expect(existsSync(join(turnRootPath(fixture.repo), "owner.json"))).toBe(true);
  } finally {
    fixture.cleanup();
  }
}, 30000);

test("a barrier failure after the child starts kills that child and rolls back", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  mkdirSync(fixture.barrierDir, { recursive: true });
  mkdirSync(join(fixture.barrierDir, "after-spawn.ready"));
  let childPid: number | null = null;
  try {
    const result = runCli(fixture, { env: { [BARRIER_ENV]: fixture.barrierDir } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: internal:");
    const keys = runKeys(fixture);
    expect(keys).toHaveLength(1);
    const runDir = join(runsRoot(fixture), keys[0] as string);
    const identity = readIdentity(runDir);
    if (identity !== null) childPid = identity.pid;
    if (childPid !== null) expect(isAlive(childPid)).toBe(false);
    const state = readState(runDir);
    expect(state.status).toBe("failed");
    expect(state.childPid).toBeNull();
    expect(state.workRoot).toBeNull();
    expect(turnDirs(fixture.repo, keys[0] as string)).toEqual([]);
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    expect(existsSync(join(turnRootPath(fixture.repo), "owner.json"))).toBe(true);
  } finally {
    killNow(childPid);
    fixture.cleanup();
  }
}, 30000);

test("a failure after the child PID is persisted still kills that child", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let running: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  let childPid: number | null = null;
  try {
    running = startCli(fixture, "after-child-pid");
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "after-child-pid.ready")),
      "barrier after-child-pid",
    );
    const key = runKeys(fixture)[0] as string;
    const runDir = join(runsRoot(fixture), key);
    await waitFor(() => readIdentity(runDir) !== null, "child identity");
    const identity = readIdentity(runDir) as ChildIdentity;
    childPid = identity.pid;
    expect(isAlive(childPid)).toBe(true);
    expect(carriesToken(childPid, identity.token)).toBe(true);

    writeFileSync(join(fixture.barrierDir, "after-child-pid.fail"), "", "utf8");
    const result = await running.done;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: internal:");
    expect(isAlive(childPid)).toBe(false);
    const state = readState(runDir);
    expect(state.status).toBe("failed");
    expect(state.childPid).toBeNull();
    expect(state.workRoot).toBeNull();
    expect(turnDirs(fixture.repo, key)).toEqual([]);
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    expectNoEffect(runDir);
  } finally {
    killNow(childPid);
    running?.child.kill("SIGKILL");
    fixture.cleanup();
  }
}, 30000);

test("a failed run removes its worktree and turn directory", () => {
  const fixture = makeFixture(undefined, ["other-file.md"]);
  try {
    const result = runCli(fixture);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: path:");
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    const keys = runKeys(fixture);
    expect(keys).toHaveLength(1);
    const state = readState(join(runsRoot(fixture), keys[0] as string));
    expect(state.status).toBe("failed");
    expect(state.workRoot).toBeNull();
    expect(turnDirs(fixture.repo, keys[0] as string)).toEqual([]);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(turnRootPath(fixture.repo), "owner.json"))).toBe(true);
  } finally {
    fixture.cleanup();
  }
}, 30000);
