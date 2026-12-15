import { expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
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
const childScript = join(repoRoot, "packages/runner/src/fake-child.ts");
const BRIEF = "Add a deterministic note.";
const ALLOW = ["patrol-note.md"];
const BARRIER_ENV = "PATROL_TEST_BARRIER_DIR";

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
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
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
  base: string;
  barrierDir: string;
  cleanup: () => void;
}

function makeFixture(fake?: unknown): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "patrol-o22b-")));
  const repo = join(root, "repo");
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
  const base = mustGit(repo, ["rev-parse", "HEAD"]).trim();
  const card = join(root, "card.md");
  writeFileSync(
    card,
    [
      "---",
      `base: ${base}`,
      "allow:",
      ...ALLOW.map((entry) => `  - ${entry}`),
      "---",
      BRIEF,
      "",
    ].join("\n"),
    "utf8",
  );
  const barrierDir = join(root, "barrier");
  mkdirSync(barrierDir, { mode: 0o700 });
  return {
    root,
    repo,
    card,
    base,
    barrierDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(fixture: Fixture, env: NodeJS.ProcessEnv = process.env): CliResult {
  const result = spawnSync(
    "bun",
    [cliPath, "run", "--repo", fixture.repo, "--card", fixture.card],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env,
      timeout: 20000,
    },
  );
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function startCli(
  fixture: Fixture,
  env: NodeJS.ProcessEnv,
): { child: ChildProcess; done: Promise<CliResult> } {
  const child = spawn("bun", [cliPath, "run", "--repo", fixture.repo, "--card", fixture.card], {
    cwd: repoRoot,
    env,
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
  const done = new Promise<CliResult>((resolveDone) => {
    child.once("close", (code) => resolveDone({ code, stdout, stderr }));
  });
  return { child, done };
}

function barrierEnv(fixture: Fixture, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, [BARRIER_ENV]: fixture.barrierDir, ...extra };
}

function release(fixture: Fixture, name: string): void {
  writeFileSync(join(fixture.barrierDir, `${name}.release`), "go\n");
}

/** Release every window the scenario does not want to stop at. */
function passWindows(fixture: Fixture, ...names: string[]): void {
  for (const name of names) release(fixture, name);
}

function fail(fixture: Fixture, name: string): void {
  writeFileSync(join(fixture.barrierDir, `${name}.fail`), "fail\n");
}

async function waitFor(predicate: () => boolean, label: string, ms = 10000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function killHard(child: ChildProcess | undefined): void {
  if (child?.pid === undefined) return;
  try {
    process.kill(child.pid, "SIGKILL");
  } catch {
    return;
  }
}

function field(output: string, name: string): string {
  const line = output.split("\n").find((entry) => entry.startsWith(`${name}: `));
  if (line === undefined) throw new Error(`missing field: ${name}`);
  return line.slice(name.length + 2).trim();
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

interface ChildIdentity {
  schema: string;
  pid: number;
  pgid: number;
  startedAt: string;
  token: string;
  turn: string;
}

function gitDirOf(repo: string): string {
  return realpathSync(mustGit(repo, ["rev-parse", "--absolute-git-dir"]).trim());
}

function runsRootOf(repo: string): string {
  return join(gitDirOf(repo), "patrol", "runs");
}

function singleRunKey(repo: string): string {
  const entries = readdirSync(runsRootOf(repo)).filter((name) =>
    existsSync(join(runsRootOf(repo), name, "state.json")),
  );
  if (entries.length !== 1) throw new Error(`expected one run, found ${entries.length}`);
  return entries[0] as string;
}

function runDirOf(repo: string, runKey: string): string {
  return join(runsRootOf(repo), runKey);
}

function readState(repo: string, runKey: string): StateView {
  return JSON.parse(readFileSync(join(runDirOf(repo, runKey), "state.json"), "utf8")) as StateView;
}

function childIdentityOf(repo: string, runKey: string): ChildIdentity | null {
  const file = join(runDirOf(repo, runKey), "child.identity.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as ChildIdentity;
}

function worktreeCount(repo: string): number {
  return mustGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
}

/** Independent evidence about the instance: the kernel's start time for that pid. */
function instanceStartedAt(pid: number): string | null {
  const state = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  if ((state.stdout ?? "").trim().startsWith("Z") || (state.stdout ?? "").trim() === "")
    return null;
  const started = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" });
  const value = (started.stdout ?? "").trim();
  return value === "" ? null : value;
}

/** A `ps` that answers for everything except the target pid, which it refuses to inspect. */
function hidingPs(fixture: Fixture, target: number | null): NodeJS.ProcessEnv {
  const stub = join(fixture.root, "stub");
  const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
  if (!existsSync(stub)) {
    mkdirSync(stub);
    const hide = join(fixture.root, "hide.pid");
    writeFileSync(
      join(stub, "ps"),
      [
        "#!/bin/sh",
        `hide="${hide}"`,
        'if [ -f "$hide" ]; then',
        '  target=$(cat "$hide")',
        '  for a in "$@"; do',
        '    if [ "$a" = "$target" ]; then exit 1; fi',
        "  done",
        "fi",
        `exec ${realPs} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(stub, "ps"), 0o755);
    writeFileSync(hide, target === null ? "0\n" : `${target}\n`);
  } else {
    writeFileSync(join(fixture.root, "hide.pid"), target === null ? "0\n" : `${target}\n`);
  }
  return { PATH: `${stub}:${process.env.PATH ?? ""}` };
}

/** Pids whose argv names this run's turn file: independent of the published record. */
function pidsForTurn(runDir: string): number[] {
  const listing = spawnSync("ps", ["-ww", "-eo", "pid=,args="], { encoding: "utf8" });
  const turnPath = join(runDir, "turn.json");
  const pids: number[] = [];
  for (const line of (listing.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    if (!(match[2] ?? "").includes(turnPath)) continue;
    pids.push(Number(match[1]));
  }
  return pids;
}

function killPid(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
}

test("demo: a hard kill between spawn and childPid is recovered by proving the child's identity", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    passWindows(fixture, "before-work-root", "before-child-identity");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "after-spawn.ready")),
      "after-spawn barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("running");
    expect(state.childPid).toBeNull();
    const identity = childIdentityOf(fixture.repo, runKey) as ChildIdentity;
    expect(identity.pid).toBeGreaterThan(0);
    expect(identity.pgid).toBe(identity.pid);
    expect(identity.turn).toBe(join(runDirOf(fixture.repo, runKey), "turn.json"));
    expect(instanceStartedAt(identity.pid)).toBe(identity.startedAt);
    expect(worktreeCount(fixture.repo)).toBe(2);
    childPid = identity.pid;

    killHard(controller);
    await running.done;
    controller = undefined;
    expect(instanceStartedAt(childPid as number)).toBe(identity.startedAt);

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("interrupted");
    expect(field(reopened.stdout, "cause")).toContain("controller died");
    expect(instanceStartedAt(childPid as number)).toBeNull();
    expect(childIdentityOf(fixture.repo, runKey)).toBeNull();
    const recovered = readState(fixture.repo, runKey);
    expect(recovered.status).toBe("interrupted");
    expect(recovered.childPid).toBeNull();
    expect(recovered.workRoot).toBeNull();
    expect(recovered.effect).toBeNull();
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(existsSync(join(gitDirOf(fixture.repo), "patrol", "turns", runKey))).toBe(false);
    expect(existsSync(join(runDirOf(fixture.repo, runKey), "effect"))).toBe(false);

    const again = runCli(fixture);
    expect(again.code).toBe(1);
    expect(field(again.stdout, "status")).toBe("interrupted");
  } finally {
    killPid(childPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("a decoy that names this run in argv but does not carry its token survives", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let controller: ChildProcess | undefined;
  let decoy: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    passWindows(fixture, "before-work-root", "before-child-identity");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "after-spawn.ready")),
      "after-spawn barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const identity = childIdentityOf(fixture.repo, runKey) as ChildIdentity;
    childPid = identity.pid;
    killHard(controller);
    await running.done;
    controller = undefined;

    const turnPath = join(runDirOf(fixture.repo, runKey), "turn.json");
    decoy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)", childScript, turnPath], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, PATROL_RUN_TOKEN: "not-this-run" },
    });
    const decoyPid = decoy.pid as number;
    expect(instanceStartedAt(decoyPid)).not.toBeNull();

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(field(reopened.stdout, "status")).toBe("interrupted");
    expect(instanceStartedAt(childPid as number)).toBeNull();
    expect(instanceStartedAt(decoyPid)).not.toBeNull();
  } finally {
    killPid(childPid);
    killPid(decoy?.pid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("a recorded instance that does not match is refused without signalling or changing the state", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    passWindows(fixture, "before-work-root", "before-child-identity");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "after-spawn.ready")),
      "after-spawn barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const identity = childIdentityOf(fixture.repo, runKey) as ChildIdentity;
    childPid = identity.pid;
    killHard(controller);
    await running.done;
    controller = undefined;

    const identityFile = join(runDirOf(fixture.repo, runKey), "child.identity.json");
    writeFileSync(
      identityFile,
      `${JSON.stringify({ ...identity, startedAt: "Mon Jan  1 00:00:00 2001" }, null, 2)}\n`,
    );

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("instance does not match");
    expect(instanceStartedAt(childPid as number)).toBe(identity.startedAt);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("running");
    expect(state.childPid).toBeNull();
    expect(existsSync(join(gitDirOf(fixture.repo), "patrol", "turns", runKey))).toBe(true);
  } finally {
    killPid(childPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("a failure at the spawn window kills the child before writing failed", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let childPid: number | undefined;
  let controller: ChildProcess | undefined;
  try {
    passWindows(fixture, "before-work-root");
    fail(fixture, "after-spawn");
    writeFileSync(join(fixture.barrierDir, "before-child-identity.hold"), "", "utf8");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "before-child-identity.ready")),
      "before-child-identity barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const runDir = runDirOf(fixture.repo, runKey);
    await waitFor(() => pidsForTurn(runDir).length === 1, "spawned child");
    childPid = pidsForTurn(runDir)[0] as number;
    expect(instanceStartedAt(childPid)).not.toBeNull();
    expect(childIdentityOf(fixture.repo, runKey)).toBeNull();
    writeFileSync(join(fixture.barrierDir, "before-child-identity.release"), "go\n");
    const result = await running.done;
    controller = undefined;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: state:");
    expect(instanceStartedAt(childPid)).toBeNull();
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("failed");
    expect(state.childPid).toBeNull();
    expect(state.workRoot).toBeNull();
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(existsSync(join(gitDirOf(fixture.repo), "patrol", "turns", runKey))).toBe(false);
    expect(existsSync(join(runDirOf(fixture.repo, runKey), "effect"))).toBe(false);
    expect(childIdentityOf(fixture.repo, runKey)).toBeNull();
  } finally {
    killPid(childPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("a rollback that cannot prove the instance keeps the run recoverable", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  const stub = join(fixture.root, "stub");
  const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(stub);
  writeFileSync(
    join(stub, "ps"),
    [
      "#!/bin/sh",
      `if [ -f "${join(fixture.root, "break-ps")}" ]; then exit 1; fi`,
      `exec ${realPs} "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(join(stub, "ps"), 0o755);
  const env = barrierEnv(fixture, { PATH: `${stub}:${process.env.PATH ?? ""}` });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    passWindows(fixture, "before-work-root", "before-child-identity", "after-spawn");
    const running = startCli(fixture, env);
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "after-child-pid.ready")),
      "after-child-pid barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const identity = childIdentityOf(fixture.repo, runKey) as ChildIdentity;
    childPid = identity.pid;
    expect(instanceStartedAt(childPid)).not.toBeNull();

    writeFileSync(join(fixture.root, "break-ps"), "1\n");
    fail(fixture, "after-child-pid");
    const result = await running.done;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: state:");
    expect(result.stderr).toContain("could not be stopped");
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("running");
    expect(state.childPid).toBe(identity.pid);
    expect(state.controllerPid).toBeNull();
    expect(existsSync(join(gitDirOf(fixture.repo), "patrol", "turns", runKey))).toBe(true);
    expect(instanceStartedAt(childPid)).not.toBeNull();
  } finally {
    killPid(childPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("a pre-existing barrier marker is never truncated and the child is rolled back", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let childPid: number | undefined;
  let controller: ChildProcess | undefined;
  try {
    passWindows(fixture, "before-work-root", "before-child-identity");
    const marker = join(fixture.barrierDir, "after-child-pid.ready");
    writeFileSync(marker, "preexisting\n", "utf8");
    writeFileSync(join(fixture.barrierDir, "after-spawn.hold"), "", "utf8");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "after-spawn.ready")),
      "after-spawn barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const identity = childIdentityOf(fixture.repo, runKey) as ChildIdentity;
    childPid = identity.pid;
    expect(instanceStartedAt(childPid)).toBe(identity.startedAt);
    writeFileSync(join(fixture.barrierDir, "after-spawn.release"), "go\n");
    const result = await running.done;
    controller = undefined;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists");
    expect(readFileSync(marker, "utf8")).toBe("preexisting\n");
    expect(instanceStartedAt(childPid)).toBeNull();
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("failed");
    expect(state.childPid).toBeNull();
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(existsSync(join(gitDirOf(fixture.repo), "patrol", "turns", runKey))).toBe(false);
  } finally {
    killPid(childPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("a hard kill before the identity is published is recovered from the process itself", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    passWindows(fixture, "before-work-root");
    writeFileSync(join(fixture.barrierDir, "before-child-identity.hold"), "", "utf8");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "before-child-identity.ready")),
      "before-child-identity barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const runDir = runDirOf(fixture.repo, runKey);
    await waitFor(() => pidsForTurn(runDir).length === 1, "spawned child");
    childPid = pidsForTurn(runDir)[0] as number;
    const startedAt = instanceStartedAt(childPid);
    expect(startedAt).not.toBeNull();
    expect(readState(fixture.repo, runKey).childPid).toBeNull();
    expect(childIdentityOf(fixture.repo, runKey)).toBeNull();

    killHard(controller);
    await running.done;
    controller = undefined;
    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("interrupted");
    expect(instanceStartedAt(childPid as number)).toBeNull();
    expect(childIdentityOf(fixture.repo, runKey)).toBeNull();
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("interrupted");
    expect(state.childPid).toBeNull();
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(existsSync(join(gitDirOf(fixture.repo), "patrol", "turns", runKey))).toBe(false);
    expect(existsSync(join(runDir, "effect"))).toBe(false);
  } finally {
    killPid(childPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("an unreadable target inspection refuses the recovery instead of calling it gone", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    passWindows(fixture, "before-work-root", "before-child-identity");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "after-spawn.ready")),
      "after-spawn barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const identity = childIdentityOf(fixture.repo, runKey) as ChildIdentity;
    childPid = identity.pid;
    killHard(controller);
    await running.done;
    controller = undefined;

    const reopened = runCli(fixture, hidingPs(fixture, childPid));
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("cannot be");
    expect(instanceStartedAt(childPid)).toBe(identity.startedAt);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("running");
    expect(existsSync(join(gitDirOf(fixture.repo), "patrol", "turns", runKey))).toBe(true);
    expect(childIdentityOf(fixture.repo, runKey)).not.toBeNull();
  } finally {
    killPid(childPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("a registered pid whose evidence contradicts the record is refused, not skipped", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  let decoyPid: number | undefined;
  try {
    passWindows(fixture, "before-work-root", "before-child-identity", "after-spawn");
    writeFileSync(join(fixture.barrierDir, "after-child-pid.hold"), "", "utf8");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrierDir, "after-child-pid.ready")),
      "after-child-pid barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const runDir = runDirOf(fixture.repo, runKey);
    const identity = childIdentityOf(fixture.repo, runKey) as ChildIdentity;
    childPid = identity.pid;
    killHard(controller);
    await running.done;
    controller = undefined;
    killPid(childPid);
    await waitFor(() => instanceStartedAt(childPid as number) === null, "own child gone");

    const turnPath = join(runDir, "turn.json");
    const decoy = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 20000)", childScript, turnPath],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, PATROL_RUN_TOKEN: "not-this-run" },
      },
    );
    decoyPid = decoy.pid as number;
    writeFileSync(
      join(runDir, "child.identity.json"),
      `${JSON.stringify({ ...identity, pid: decoyPid, pgid: decoyPid }, null, 2)}\n`,
    );
    const stateWithDecoy = readState(fixture.repo, runKey);
    writeFileSync(
      join(runDir, "state.json"),
      `${JSON.stringify({ ...stateWithDecoy, childPid: decoyPid }, null, 2)}\n`,
    );

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("cannot be verified");
    expect(instanceStartedAt(decoyPid)).not.toBeNull();
    expect(readState(fixture.repo, runKey).status).toBe("running");
  } finally {
    killPid(childPid);
    killPid(decoyPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);

test("a cancellation that cannot prove the child keeps the run recoverable", async () => {
  const fixture = makeFixture({ delayMs: 20000 });
  let controller: ChildProcess | undefined;
  let childPid: number | undefined;
  try {
    const running = startCli(fixture, { ...process.env, ...hidingPs(fixture, null) });
    controller = running.child;
    await waitFor(() => {
      const keys = existsSync(runsRootOf(fixture.repo))
        ? readdirSync(runsRootOf(fixture.repo))
        : [];
      return (
        keys.length === 1 && pidsForTurn(runDirOf(fixture.repo, keys[0] as string)).length === 1
      );
    }, "spawned child");
    const runKey = singleRunKey(fixture.repo);
    await waitFor(() => childIdentityOf(fixture.repo, runKey) !== null, "child identity");
    const identity = childIdentityOf(fixture.repo, runKey) as ChildIdentity;
    childPid = identity.pid;
    hidingPs(fixture, childPid);
    controller.kill("SIGTERM");
    const result = await running.done;
    controller = undefined;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: state:");
    expect(result.stderr).toContain("could not be stopped");
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("running");
    expect(state.childPid).toBe(childPid);
    expect(instanceStartedAt(childPid)).toBe(identity.startedAt);
  } finally {
    killPid(childPid);
    killHard(controller);
    fixture.cleanup();
  }
}, 30000);
