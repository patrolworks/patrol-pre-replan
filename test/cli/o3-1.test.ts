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
const BRIEF = "Add a deterministic note.";
const ALLOW = ["patrol-note.md"];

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

interface Fixture {
  root: string;
  repo: string;
  card: string;
  base: string;
  cleanup: () => void;
}

function makeFixture(fake: unknown): Fixture {
  const root = mkdtempSync(join(tmpdir(), "patrol-o31-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  mustGit(repo, ["init", "-q"]);
  mustGit(repo, ["config", "user.name", "Patrol Test"]);
  mustGit(repo, ["config", "user.email", "patrol-test@example.invalid"]);
  writeFileSync(join(repo, "README.md"), "# Fixture\n", "utf8");
  mkdirSync(join(repo, ".patrol"));
  writeFileSync(join(repo, ".patrol", "fake.json"), `${JSON.stringify(fake)}\n`, "utf8");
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
  return { root, repo, card, base, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function startCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): { child: ChildProcess; done: Promise<CliResult> } {
  const child = spawn("bun", [cliPath, ...args], {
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
    child.once("close", (code, signal) => {
      resolveDone({ code, signal, stdout, stderr });
    });
  });
  return { child, done };
}

function runCliSync(args: string[]): CliResult {
  const result = spawnSync("bun", [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15000,
  });
  return {
    code: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function waitFor(predicate: () => boolean, label: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function killPid(pid: number | undefined, group = false): void {
  if (pid === undefined) return;
  try {
    process.kill(group ? -pid : pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function psTable(): Array<{ pid: number; ppid: number; command: string }> {
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
    env: gitEnv(),
  });
  if (result.status !== 0) throw new Error(`ps failed: ${result.stderr}`);
  return (result.stdout ?? "")
    .split("\n")
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => ({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      command: match[3] ?? "",
    }));
}

function childPidOf(controllerPid: number, runDir: string): number | null {
  for (const entry of psTable()) {
    if (
      entry.ppid === controllerPid &&
      entry.command.includes("fake-child.ts") &&
      entry.command.includes(runDir)
    ) {
      return entry.pid;
    }
  }
  return null;
}

function commandOf(pid: number): string | null {
  return psTable().find((entry) => entry.pid === pid)?.command ?? null;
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

function worktreeCount(repo: string): number {
  return mustGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
}

test("demo: reopening a running run with childPid null refuses with state error and preserves everything", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  const barrier = mkdtempSync(join(tmpdir(), "patrol-barrier-spawn-"));
  writeFileSync(join(barrier, "before-work-root.release"), "go\n");
  // The run only stops at the spawn window: the worktree windows are released up front.
  writeFileSync(join(barrier, "after-worktree-pre.release"), "go\n");
  writeFileSync(join(barrier, "after-worktree-done.release"), "go\n");
  const env = { ...process.env, PATROL_TEST_BARRIER_DIR: barrier };
  let controller: ChildProcess | undefined;
  let childPid: number | null = null;
  try {
    const running = startCli(["run", "--repo", fixture.repo, "--card", fixture.card], env);
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "after-spawn-before-child-pid.ready")),
      "after-spawn barrier ready marker",
    );
    const runKey = singleRunKey(fixture.repo);
    const runDir = join(runsRootOf(fixture.repo), runKey);
    await waitFor(() => existsSync(join(runDir, "child.ready")), "fake child ready file");
    const stateFile = join(runDir, "state.json");
    const stateBeforeRaw = readFileSync(stateFile, "utf8");
    const stateBefore = JSON.parse(stateBeforeRaw) as StateView;
    expect(stateBefore.status).toBe("running");
    expect(stateBefore.childPid).toBeNull();
    expect(stateBefore.workRoot).not.toBeNull();
    expect(stateBefore.workspace).not.toBeNull();
    expect(stateBefore.effect).toBeNull();
    const ownerBefore = readFileSync(join(stateBefore.workRoot as string, "owner.json"), "utf8");

    controller = running.child;
    const controllerPid = controller.pid;
    expect(controllerPid).toBeDefined();
    await waitFor(
      () => childPidOf(controllerPid as number, runDir) !== null,
      "spawned fake child process",
    );
    childPid = childPidOf(controllerPid as number, runDir);
    expect(childPid).not.toBeNull();
    expect(isAlive(childPid as number)).toBe(true);
    const commandBefore = commandOf(childPid as number);
    expect(commandBefore).toContain("fake-child.ts");

    killPid(controllerPid);
    const killed = await running.done;
    controller = undefined;
    expect(killed.signal).toBe("SIGKILL");
    expect(isAlive(childPid as number)).toBe(true);

    const reopened = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("child PID");
    expect(reopened.stderr).not.toContain(fixture.root);

    expect(isAlive(childPid as number)).toBe(true);
    expect(commandOf(childPid as number)).toBe(commandBefore);
    expect(readFileSync(stateFile, "utf8")).toBe(stateBeforeRaw);
    const stateAfter = JSON.parse(readFileSync(stateFile, "utf8")) as StateView;
    expect(stateAfter.status).toBe("running");
    expect(stateAfter.childPid).toBeNull();
    expect(stateAfter.workRoot).toBe(stateBefore.workRoot);
    expect(stateAfter.workspace).toBe(stateBefore.workspace);
    expect(existsSync(stateBefore.workRoot as string)).toBe(true);
    expect(existsSync(join(stateBefore.workRoot as string, "owner.json"))).toBe(true);
    expect(readFileSync(join(stateBefore.workRoot as string, "owner.json"), "utf8")).toBe(
      ownerBefore,
    );
    expect(existsSync(stateBefore.workspace as string)).toBe(true);
    expect(existsSync(join(runDir, "turn.json"))).toBe(true);
    expect(existsSync(join(runDir, "child.ready"))).toBe(true);
    expect(existsSync(join(runDir, "result.json"))).toBe(false);
    expect(existsSync(join(runDir, "effect"))).toBe(false);
    expect(
      git(fixture.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/patrol/${runKey}`]).status,
    ).not.toBe(0);
    expect(worktreeCount(fixture.repo)).toBe(2);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    killPid(controller?.pid);
    if (childPid !== null) killPid(childPid, true);
    rmSync(barrier, { recursive: true, force: true });
    fixture.cleanup();
  }
});
