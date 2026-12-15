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
  barrier: string;
  base: string;
  cleanup: () => void;
}

function makeFixture(fake?: unknown): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "patrol-o42-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  mustGit(repo, ["init", "-q"]);
  mustGit(repo, ["config", "user.name", "Patrol Test"]);
  mustGit(repo, ["config", "user.email", "patrol-test@example.invalid"]);
  writeFileSync(join(repo, "README.md"), "# Fixture\n", "utf8");
  if (fake !== undefined) {
    mkdirSync(join(repo, ".patrol"));
    writeFileSync(join(repo, ".patrol", "fake.json"), `${JSON.stringify(fake)}\n`, "utf8");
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
  const barrier = join(root, "barrier");
  mkdirSync(barrier, { mode: 0o700 });
  return {
    root,
    repo,
    card,
    barrier,
    base,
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
      env: { ...env, [BARRIER_ENV]: "" },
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
  const done = new Promise<CliResult>((resolve) => {
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

function barrierEnv(fixture: Fixture, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, [BARRIER_ENV]: fixture.barrier, ...extra };
}

function pass(fixture: Fixture, ...names: string[]): void {
  for (const name of names) {
    writeFileSync(join(fixture.barrier, `${name}.release`), "go\n");
  }
}

function hold(fixture: Fixture, name: string): void {
  writeFileSync(join(fixture.barrier, `${name}.hold`), "", "utf8");
}

async function waitFor(predicate: () => boolean, label: string, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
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

function runsRootOf(repo: string): string {
  return join(
    realpathSync(mustGit(repo, ["rev-parse", "--absolute-git-dir"]).trim()),
    "patrol",
    "runs",
  );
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

interface StateView {
  status: string;
  childPid: number | null;
  workRoot: string | null;
  workspace: string | null;
  controllerPid: number | null;
}

function readState(repo: string, runKey: string): StateView {
  return JSON.parse(readFileSync(join(runDirOf(repo, runKey), "state.json"), "utf8")) as StateView;
}

interface PhaseView {
  schema: string;
  runKey: string;
  nonce: string;
  phase: string;
}

interface ProofView {
  schema: string;
  runKey: string;
  nonce: string;
}

function readPhase(repo: string, runKey: string): PhaseView | null {
  const file = join(runDirOf(repo, runKey), "phase.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as PhaseView;
}

function readProof(repo: string, runKey: string): ProofView | null {
  const file = join(runDirOf(repo, runKey), "turn-proof.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as ProofView;
}

function turnDirOf(repo: string, runKey: string): string {
  return join(
    realpathSync(mustGit(repo, ["rev-parse", "--absolute-git-dir"]).trim()),
    "patrol",
    "turns",
    runKey,
  );
}

function worktreeCount(repo: string): number {
  return mustGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
}

async function killAt(
  fixture: Fixture,
  ready: string,
  passFirst: string[],
): Promise<{ runKey: string; runDir: string }> {
  pass(fixture, ...passFirst);
  hold(fixture, ready);
  const running = startCli(fixture, barrierEnv(fixture));
  try {
    await waitFor(() => existsSync(join(fixture.barrier, `${ready}.ready`)), `${ready} barrier`);
    const runKey = singleRunKey(fixture.repo);
    killHard(running.child);
    await running.done;
    return { runKey, runDir: runDirOf(fixture.repo, runKey) };
  } finally {
    killHard(running.child);
  }
}

/** Make the phase marker impossible to remove: a directory is not deleted by a non-recursive force removal. */
function blockPhaseRemoval(repo: string, runKey: string, label: string): void {
  const phaseFile = join(runDirOf(repo, runKey), "phase.json");
  rmSync(phaseFile, { force: true });
  mkdirSync(phaseFile);
  writeFileSync(join(phaseFile, label), "", "utf8");
}

function childProcessesFor(repo: string, runKey: string): number[] {
  const listing = spawnSync("ps", ["-ww", "-eo", "pid=,args="], { encoding: "utf8" });
  const runDir = runDirOf(repo, runKey);
  const pids: number[] = [];
  for (const line of (listing.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    if (!(match[2] ?? "").includes("fake-child.ts") || !(match[2] ?? "").includes(runDir)) continue;
    pids.push(Number(match[1]));
  }
  return pids;
}

test("demo: a hard kill at worktree-pre reopens interrupted and removes only its own resources", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  try {
    const { runKey, runDir } = await killAt(fixture, "after-worktree-pre", ["before-work-root"]);
    const killed = readState(fixture.repo, runKey);
    expect(killed.status).toBe("running");
    expect(killed.childPid).toBeNull();
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("worktree-pre");
    expect(readProof(fixture.repo, runKey)?.runKey).toBe(runKey);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(reopened.stdout).toContain("status: interrupted");
    expect(readState(fixture.repo, runKey).status).toBe("interrupted");
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    expect(readProof(fixture.repo, runKey)).toBeNull();
    expect(existsSync(join(runDir, "effect"))).toBe(false);

    const again = runCli(fixture);
    expect(again.code).toBe(1);
    expect(again.stdout).toContain("status: interrupted");
  } finally {
    fixture.cleanup();
  }
}, 40000);

test("a hard kill at worktree-done reopens interrupted and removes the worktree", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  try {
    const { runKey } = await killAt(fixture, "after-worktree-done", [
      "before-work-root",
      "after-worktree-pre",
    ]);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("worktree-done");
    expect(worktreeCount(fixture.repo)).toBe(2);
    expect(readState(fixture.repo, runKey).childPid).toBeNull();

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toContain("status: interrupted");
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(readState(fixture.repo, runKey).status).toBe("interrupted");
  } finally {
    fixture.cleanup();
  }
}, 40000);

test("a hard kill with a worktree command in flight is refused and preserves everything", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  const shim = join(fixture.root, "shim");
  const held = join(fixture.root, "held");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(shim);
  writeFileSync(
    join(shim, "git"),
    [
      "#!/bin/sh",
      'prev=""',
      "add=0",
      'for a in "$@"; do',
      '  if [ "$prev" = "worktree" ] && [ "$a" = "add" ]; then add=1; fi',
      '  prev="$a"',
      "done",
      'if [ "$add" = "1" ]; then',
      `  : > "${held}"`,
      "  sleep 3",
      "  exit 1",
      "fi",
      `exec ${realGit} "$@"`,
      "",
    ].join("\n"),
  );
  spawnSync("chmod", ["755", join(shim, "git")]);
  let controller: ChildProcess | undefined;
  try {
    pass(fixture, "before-work-root", "after-worktree-pre");
    const running = startCli(
      fixture,
      barrierEnv(fixture, { PATH: `${shim}:${process.env.PATH ?? ""}` }),
    );
    controller = running.child;
    await waitFor(() => existsSync(held), "worktree command in flight");
    const runKey = singleRunKey(fixture.repo);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("worktree-invoke");
    killHard(controller);
    await running.done;
    controller = undefined;

    const before = readFileSync(join(runDirOf(fixture.repo, runKey), "state.json"), "utf8");
    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("worktree-invoke");
    expect(readFileSync(join(runDirOf(fixture.repo, runKey), "state.json"), "utf8")).toBe(before);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("worktree-invoke");
    expect(readProof(fixture.repo, runKey)).not.toBeNull();
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(existsSync(join(turnDirOf(fixture.repo, runKey), "owner.json"))).toBe(true);
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    killHard(controller);
    fixture.cleanup();
  }
}, 40000);

test("a hard kill at spawn-attempted stays refused and keeps its resources", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  try {
    const { runKey } = await killAt(fixture, "after-spawn-before-child-pid", [
      "before-work-root",
      "after-worktree-pre",
      "after-worktree-done",
    ]);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("spawn-attempted");
    expect(readState(fixture.repo, runKey).childPid).toBeNull();
    const before = readFileSync(join(runDirOf(fixture.repo, runKey), "state.json"), "utf8");

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("child PID");
    expect(readFileSync(join(runDirOf(fixture.repo, runKey), "state.json"), "utf8")).toBe(before);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(worktreeCount(fixture.repo)).toBe(2);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("spawn-attempted");
  } finally {
    fixture.cleanup();
  }
}, 40000);

test("absent, corrupt or mis-bound phase evidence refuses without touching anything", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  try {
    const { runKey, runDir } = await killAt(fixture, "after-worktree-done", [
      "before-work-root",
      "after-worktree-pre",
    ]);
    const stateBefore = readFileSync(join(runDir, "state.json"), "utf8");
    const phase = readPhase(fixture.repo, runKey) as PhaseView;
    const proof = readProof(fixture.repo, runKey) as ProofView;
    expect(phase.nonce).toBe(proof.nonce);

    const refuse = (label: string): void => {
      const result = runCli(fixture);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("error: state:");
      expect(readFileSync(join(runDir, "state.json"), "utf8")).toBe(stateBefore);
      expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
      expect(worktreeCount(fixture.repo)).toBe(2);
      expect(label).toBe(label);
    };

    rmSync(join(runDir, "phase.json"));
    refuse("missing phase");

    writeFileSync(join(runDir, "phase.json"), "{ not json\n", "utf8");
    refuse("corrupt phase");

    writeFileSync(
      join(runDir, "phase.json"),
      `${JSON.stringify({ ...phase, nonce: "f".repeat(32) })}\n`,
    );
    refuse("divergent nonce");

    writeFileSync(join(runDir, "phase.json"), `${JSON.stringify(phase, null, 2)}\n`);
    rmSync(join(runDir, "turn-proof.json"));
    refuse("missing proof");

    writeFileSync(
      join(runDir, "turn-proof.json"),
      `${JSON.stringify({ ...proof, runKey: "0".repeat(24) })}\n`,
    );
    refuse("proof of another run");

    writeFileSync(join(runDir, "turn-proof.json"), `${JSON.stringify(proof, null, 2)}\n`);
    const recovered = runCli(fixture);
    expect(recovered.code).toBe(1);
    expect(recovered.stdout).toContain("status: interrupted");
    expect(readState(fixture.repo, runKey).status).toBe("interrupted");
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
  } finally {
    fixture.cleanup();
  }
}, 60000);

test("an interrupted cleanup is retried because the turn proof outlives the cleanup", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  let recover: { child: ChildProcess; done: Promise<CliResult> } | undefined;
  try {
    const { runKey } = await killAt(fixture, "after-worktree-done", [
      "before-work-root",
      "after-worktree-pre",
    ]);
    hold(fixture, "before-terminal-state");
    recover = startCli(fixture, barrierEnv(fixture));
    await waitFor(
      () => existsSync(join(fixture.barrier, "before-terminal-state.ready")),
      "before-terminal-state barrier",
    );
    // Cleanup already ran: the run's own resources are gone, and the terminal state is not written yet.
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(readState(fixture.repo, runKey).status).toBe("running");
    expect(readProof(fixture.repo, runKey)?.runKey).toBe(runKey);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("worktree-done");

    killHard(recover.child);
    await recover.done;
    recover = undefined;

    const retried = runCli(fixture);
    expect(retried.code).toBe(1);
    expect(retried.stderr).toBe("");
    expect(retried.stdout).toContain("status: interrupted");
    expect(readState(fixture.repo, runKey).status).toBe("interrupted");
    expect(readProof(fixture.repo, runKey)).toBeNull();
    expect(readPhase(fixture.repo, runKey)).toBeNull();
  } finally {
    killHard(recover?.child);
    fixture.cleanup();
  }
}, 40000);

test("a failure to discard the markers never rewrites a completed run", async () => {
  const fixture = makeFixture({ holdAfterEffectMs: 4000 });
  let controller: ChildProcess | undefined;
  try {
    const running = startCli(fixture, process.env);
    controller = running.child;
    let runKey = "";
    let runDir = "";
    let receipt = "";
    const settle = async (): Promise<void> => {
      await waitFor(() => {
        const keys = existsSync(runsRootOf(fixture.repo))
          ? readdirSync(runsRootOf(fixture.repo))
          : [];
        if (keys.length !== 1) return false;
        runKey = keys[0] as string;
        runDir = runDirOf(fixture.repo, runKey);
        receipt = join(runDir, "effect", "receipt.json");
        return existsSync(receipt);
      }, "run effect");
    };
    await settle();
    blockPhaseRemoval(fixture.repo, runKey, "blocked");

    const result = await running.done;
    controller = undefined;
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("status: ok");
    expect(readState(fixture.repo, runKey).status).toBe("completed");
    expect(existsSync(receipt)).toBe(true);

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(0);
    expect(reopened.stdout).toContain("reused: true");
    expect(existsSync(receipt)).toBe(true);
  } finally {
    killHard(controller);
    fixture.cleanup();
  }
}, 40000);

test("a failure to discard the markers never rewrites an interrupted run", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  let controller: ChildProcess | undefined;
  try {
    const running = startCli(fixture, process.env);
    controller = running.child;
    let runKey = "";
    await waitFor(() => {
      const keys = existsSync(runsRootOf(fixture.repo))
        ? readdirSync(runsRootOf(fixture.repo))
        : [];
      if (keys.length !== 1) return false;
      runKey = keys[0] as string;
      const state = readState(fixture.repo, runKey);
      return state.childPid !== null;
    }, "recorded child pid");
    blockPhaseRemoval(fixture.repo, runKey, "blocked");

    controller.kill("SIGTERM");
    const result = await running.done;
    controller = undefined;
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("status: interrupted");
    expect(readState(fixture.repo, runKey).status).toBe("interrupted");

    const reopened = runCli(fixture);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toContain("status: interrupted");
    expect(readState(fixture.repo, runKey).status).toBe("interrupted");
  } finally {
    killHard(controller);
    fixture.cleanup();
  }
}, 40000);

test("a write-ahead failure before the worktree command leaves the worktree uncreated", async () => {
  const fixture = makeFixture({ delayMs: 15000 });
  const shim = join(fixture.root, "shim");
  const log = join(fixture.root, "git-invocations");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(shim);
  writeFileSync(
    join(shim, "git"),
    [
      "#!/bin/sh",
      'prev=""',
      "add=0",
      'for a in "$@"; do',
      '  if [ "$prev" = "worktree" ] && [ "$a" = "add" ]; then add=1; fi',
      '  prev="$a"',
      "done",
      'if [ "$add" = "1" ]; then echo "worktree add" >> "' + log + '"; fi',
      "exec " + realGit + ' "$@"',
      "",
    ].join("\n"),
  );
  spawnSync("chmod", ["755", join(shim, "git")]);
  let controller: ChildProcess | undefined;
  try {
    pass(fixture, "before-work-root");
    hold(fixture, "after-worktree-pre");
    const running = startCli(
      fixture,
      barrierEnv(fixture, { PATH: `${shim}:${process.env.PATH ?? ""}` }),
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrier, "after-worktree-pre.ready")),
      "after-worktree-pre barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("worktree-pre");
    blockPhaseRemoval(fixture.repo, runKey, "blocked");
    writeFileSync(join(fixture.barrier, "after-worktree-pre.release"), "go\n");

    const result = await running.done;
    controller = undefined;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: state:");
    expect(result.stderr).toContain("phase could not be published");
    expect(existsSync(log)).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(readState(fixture.repo, runKey).status).toBe("failed");
  } finally {
    killHard(controller);
    fixture.cleanup();
  }
}, 40000);

test("a write-ahead failure before the spawn leaves no child running", async () => {
  const fixture = makeFixture({ delayMs: 4000 });
  let controller: ChildProcess | undefined;
  try {
    pass(fixture, "before-work-root", "after-worktree-pre", "after-spawn-before-child-pid");
    hold(fixture, "after-worktree-done");
    const running = startCli(fixture, barrierEnv(fixture));
    controller = running.child;
    await waitFor(
      () => existsSync(join(fixture.barrier, "after-worktree-done.ready")),
      "after-worktree-done barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("worktree-done");
    blockPhaseRemoval(fixture.repo, runKey, "blocked");
    writeFileSync(join(fixture.barrier, "after-worktree-done.release"), "go\n");

    // Independent witness: a spawned turn announces itself as a process naming this run directory.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(childProcessesFor(fixture.repo, runKey)).toEqual([]);

    const result = await running.done;
    controller = undefined;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("phase could not be published");
    expect(childProcessesFor(fixture.repo, runKey)).toEqual([]);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("failed");
    expect(state.childPid).toBeNull();
  } finally {
    killHard(controller);
    fixture.cleanup();
  }
}, 40000);

test("a completed run keeps no phase evidence behind and still reuses its effect", () => {
  const fixture = makeFixture();
  try {
    const first = runCli(fixture);
    expect(first.code).toBe(0);
    const runKey = singleRunKey(fixture.repo);
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    expect(readProof(fixture.repo, runKey)).toBeNull();
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);

    const second = runCli(fixture);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("reused: true");
    expect(readState(fixture.repo, runKey).status).toBe("completed");
  } finally {
    fixture.cleanup();
  }
}, 40000);
