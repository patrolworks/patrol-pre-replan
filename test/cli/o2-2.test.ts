import { expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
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

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function mustGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout ?? "";
}

interface Fixture {
  root: string;
  repo: string;
  card: string;
  barrierDir: string;
  base: string;
  cleanup: () => void;
}

function makeFixture(allow: string[] = ["patrol-note.md"], fake?: unknown): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "patrol-o22-")));
  const repo = join(root, "repo");
  const barrierDir = join(root, "barriers");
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
      ...allow.map((entry) => `  - ${entry}`),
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
    barrierDir,
    base,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): ProcessResult {
  const result = spawnSync("bun", [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, [BARRIER_ENV]: "" },
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const BARRIER_ENV = "PATROL_BARRIER_DIR";

function startCli(
  fixture: Fixture,
  hold: string,
): { child: ChildProcess; done: Promise<ProcessResult> } {
  mkdirSync(fixture.barrierDir, { recursive: true });
  writeFileSync(join(fixture.barrierDir, `${hold}.hold`), "", "utf8");
  const child = spawn("bun", [cliPath, "run", "--repo", fixture.repo, "--card", fixture.card], {
    cwd: repoRoot,
    env: { ...process.env, [BARRIER_ENV]: fixture.barrierDir },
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
    await sleep(25);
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

function turnDirs(key: string): string[] {
  const root = tmpdir();
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => name.startsWith(`patrol-turn-${key}-`));
}

function worktreePaths(repo: string): string[] {
  return mustGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

function runChildren(runDir: string): number[] {
  const result = spawnSync("ps", ["-ww", "-eo", "pid=,command="], { encoding: "utf8" });
  const pids: number[] = [];
  for (const line of (result.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    if (!(match[2] ?? "").includes("fake-child.ts")) continue;
    if (!(match[2] ?? "").includes(runDir)) continue;
    pids.push(Number(match[1]));
  }
  return pids;
}

async function killBarrier(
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

test("a hard kill before the workspace path is persisted leaves no directory behind", async () => {
  const fixture = makeFixture();
  let running: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  try {
    running = startCli(fixture, "after-workroot");
    const { key, runDir } = await killBarrier(fixture, running, "after-workroot");
    const killed = readState(runDir);
    expect(killed.status).toBe("prepared");
    expect(killed.workRoot).toBeNull();
    expect(killed.childPid).toBeNull();
    expect(turnDirs(key)).toHaveLength(1);

    const reopened = runCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(reopened.stdout).toContain("status: interrupted");
    expect(reopened.stdout).toContain("interrupted: controller died before completion");
    const state = readState(runDir);
    expect(state.status).toBe("interrupted");
    expect(state.workRoot).toBeNull();
    expect(turnDirs(key)).toEqual([]);
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    expect(runKeys(fixture)).toEqual([key]);

    const again = runCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(again.code).toBe(1);
    expect(again.stdout).toContain("status: interrupted");
    expect(readState(runDir).status).toBe("interrupted");
    expect(runKeys(fixture)).toEqual([key]);
    expect(turnDirs(key)).toEqual([]);
  } finally {
    if (running !== undefined && running.child.exitCode === null) running.child.kill("SIGKILL");
    fixture.cleanup();
  }
}, 30000);

test("a hard kill after the child starts but before its PID is persisted kills that child", async () => {
  const fixture = makeFixture(["patrol-note.md"], { delayMs: 20000 });
  let running: { child: ChildProcess; done: Promise<ProcessResult> } | undefined;
  try {
    running = startCli(fixture, "after-spawn");
    const { key, runDir } = await killBarrier(fixture, running, "after-spawn");
    const killed = readState(runDir);
    expect(killed.status).toBe("running");
    expect(killed.childPid).toBeNull();
    expect(killed.workRoot).not.toBeNull();
    await waitFor(() => existsSync(join(runDir, "child.ready")), "child ready");
    const childPid = runChildren(runDir)[0];
    expect(childPid).toBeNumber();
    expect(worktreePaths(fixture.repo)).toHaveLength(2);

    const reopened = runCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(reopened.stdout).toContain("status: interrupted");
    expect(runChildren(runDir)).toEqual([]);
    expect(existsSync(join(runDir, "child.ready"))).toBe(false);
    const state = readState(runDir);
    expect(state.status).toBe("interrupted");
    expect(state.childPid).toBeNull();
    expect(state.workRoot).toBeNull();
    expect(turnDirs(key)).toEqual([]);
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    expect(runKeys(fixture)).toEqual([key]);

    const again = runCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(again.code).toBe(1);
    expect(again.stdout).toContain("status: interrupted");
    expect(runKeys(fixture)).toEqual([key]);
    expect(runChildren(runDir)).toEqual([]);
  } finally {
    if (running !== undefined && running.child.exitCode === null) running.child.kill("SIGKILL");
    fixture.cleanup();
  }
}, 30000);

test("the orphan cleanup only touches directories that belong to the run key", async () => {
  const fixture = makeFixture();
  try {
    const neighbour = realpathSync(mkdtempSync(join(tmpdir(), "patrol-turn-neighbour-")));
    const unrelated = realpathSync(mkdtempSync(join(tmpdir(), "patrol-other-")));
    try {
      const running = startCli(fixture, "after-workroot");
      const { key, runDir } = await killBarrier(fixture, running, "after-workroot");
      expect(turnDirs(key)).toHaveLength(1);
      const reopened = runCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
      expect(reopened.code).toBe(1);
      expect(readState(runDir).status).toBe("interrupted");
      expect(turnDirs(key)).toEqual([]);
      expect(existsSync(neighbour)).toBe(true);
      expect(existsSync(unrelated)).toBe(true);
      expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    } finally {
      rmSync(neighbour, { recursive: true, force: true });
      rmSync(unrelated, { recursive: true, force: true });
    }
  } finally {
    fixture.cleanup();
  }
}, 30000);

test("a failed run removes its worktree and turn directory", () => {
  const fixture = makeFixture(["other-file.md"]);
  try {
    const result = runCli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: path:");
    expect(worktreePaths(fixture.repo)).toEqual([fixture.repo]);
    const keys = runKeys(fixture);
    expect(keys).toHaveLength(1);
    const state = readState(join(runsRoot(fixture), keys[0] as string));
    expect(state.status).toBe("failed");
    expect(state.workRoot).toBeNull();
    expect(turnDirs(keys[0] as string)).toEqual([]);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    fixture.cleanup();
  }
}, 30000);
