import { expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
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

interface FixtureOptions {
  fake?: unknown;
}

interface Fixture {
  root: string;
  repo: string;
  card: string;
  base: string;
  cleanup: () => void;
}

function writeCard(path: string, base: string): void {
  writeFileSync(
    path,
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
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "patrol-o22a-"));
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
  writeCard(card, base);
  return { root, repo, card, base, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function cloneFixture(source: Fixture): Fixture {
  const root = mkdtempSync(join(tmpdir(), "patrol-o22a-clone-"));
  const repo = join(root, "repo");
  const cloned = spawnSync("git", ["clone", "--quiet", source.repo, repo], {
    encoding: "utf8",
    env: gitEnv(),
  });
  if (cloned.status !== 0) throw new Error(`git clone failed: ${cloned.stderr}`);
  return {
    root,
    repo,
    card: source.card,
    base: source.base,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runCliSync(args: string[], env: NodeJS.ProcessEnv = process.env): CliResult {
  const result = spawnSync("bun", [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env,
    timeout: 15000,
  });
  return {
    code: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function startCli(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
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

function killHard(child: ChildProcess | undefined): void {
  if (child?.pid !== undefined) {
    try {
      process.kill(child.pid, "SIGKILL");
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

function turnRootOf(repo: string): string {
  return join(gitDirOf(repo), "patrol", "turns");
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

function readState(repo: string, runKey: string): StateView {
  return JSON.parse(
    readFileSync(join(runsRootOf(repo), runKey, "state.json"), "utf8"),
  ) as StateView;
}

function writeState(repo: string, runKey: string, state: StateView): void {
  writeFileSync(
    join(runsRootOf(repo), runKey, "state.json"),
    `${JSON.stringify(state, null, 2)}\n`,
    "utf8",
  );
}

function worktreeCount(repo: string): number {
  return mustGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
}

function runKeyFor(base: string): string {
  const digest = createHash("sha256")
    .update(`patrol-card/1\n${base}\n${ALLOW.join("\n")}\n---\n${BRIEF}`)
    .digest("hex");
  return digest.slice(0, 24);
}

function barrierEnv(directory: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, PATROL_TEST_BARRIER_DIR: directory, ...extra };
}

test("demo: hard kill before workRoot is recovered from the stable root with another TMPDIR and preserves a clone with the same card", async () => {
  const fixture = makeFixture();
  const neighbour = cloneFixture(fixture);
  const barrierA = mkdtempSync(join(tmpdir(), "patrol-barrier-a-"));
  const barrierB = mkdtempSync(join(tmpdir(), "patrol-barrier-b-"));
  const alternateTmp = mkdtempSync(join(tmpdir(), "patrol-alt-tmp-"));
  const foreignWt = join(realpathSync(fixture.root), "foreign-wt");
  let childA: ChildProcess | undefined;
  let childB: ChildProcess | undefined;
  try {
    mustGit(fixture.repo, ["worktree", "add", "--detach", "--quiet", foreignWt, fixture.base]);
    rmSync(foreignWt, { recursive: true, force: true });
    const foreignMetadata = readdirSync(join(gitDirOf(fixture.repo), "worktrees"));
    expect(foreignMetadata.length).toBe(1);

    const runningA = startCli(
      ["run", "--repo", fixture.repo, "--card", fixture.card],
      barrierEnv(barrierA),
    );
    childA = runningA.child;
    await waitFor(
      () => existsSync(join(barrierA, "before-work-root.ready")),
      "barrier A ready marker",
    );
    const runKey = singleRunKey(fixture.repo);
    expect(runKey).toBe(runKeyFor(fixture.base));
    const turnA = join(turnRootOf(fixture.repo), runKey);
    const ownerA = JSON.parse(readFileSync(join(turnA, "owner.json"), "utf8")) as {
      schema: string;
      run: string;
      repo: string;
      root: string;
    };
    expect(ownerA.schema).toBe("turn-owner/1");
    expect(ownerA.run).toBe(runKey);
    expect(ownerA.repo).toBe(gitDirOf(fixture.repo));
    expect(ownerA.root).toBe(turnRootOf(fixture.repo));
    const prepared = readState(fixture.repo, runKey);
    expect(prepared.status).toBe("prepared");
    expect(prepared.workRoot).toBeNull();
    expect(prepared.workspace).toBeNull();

    // The barrier stops at every window it reaches; this test only wants `before-work-root`, so the
    // later windows are released up front and clone B can finish after the kill of A.
    for (const later of ["before-child-identity", "after-spawn", "after-child-pid"]) {
      writeFileSync(join(barrierB, `${later}.release`), "go\n");
    }
    const runningB = startCli(
      ["run", "--repo", neighbour.repo, "--card", neighbour.card],
      barrierEnv(barrierB),
    );
    childB = runningB.child;
    await waitFor(
      () => existsSync(join(barrierB, "before-work-root.ready")),
      "barrier B ready marker",
    );
    const turnB = join(turnRootOf(neighbour.repo), runKey);
    expect(singleRunKey(neighbour.repo)).toBe(runKey);
    expect(existsSync(join(turnB, "owner.json"))).toBe(true);
    expect(readState(neighbour.repo, runKey).status).toBe("prepared");

    killHard(childA);
    await withTimeout(runningA.done, 5000, "controller A hard kill");
    childA = undefined;
    expect(existsSync(turnA)).toBe(true);
    expect(readState(fixture.repo, runKey).status).toBe("prepared");

    const reopened = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card], {
      ...process.env,
      TMPDIR: alternateTmp,
    });
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("interrupted");
    expect(field(reopened.stdout, "cause")).toContain("controller died");
    expect(reopened.stdout).not.toContain("patch:");
    expect(reopened.stdout).not.toContain("receipt:");
    const recovered = readState(fixture.repo, runKey);
    expect(recovered.status).toBe("interrupted");
    expect(recovered.workRoot).toBeNull();
    expect(recovered.workspace).toBeNull();
    expect(recovered.effect).toBeNull();
    expect(existsSync(turnA)).toBe(false);
    expect(existsSync(join(turnA, "workspace"))).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(2);
    expect(foreignMetadata.length).toBe(1);
    expect(mustGit(fixture.repo, ["worktree", "list", "--porcelain"])).toContain(
      `worktree ${foreignWt}`,
    );
    expect(
      existsSync(join(gitDirOf(fixture.repo), "worktrees", foreignMetadata[0] as string)),
    ).toBe(true);
    expect(
      git(fixture.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/patrol/${runKey}`]).status,
    ).not.toBe(0);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");

    expect(existsSync(turnB)).toBe(true);
    expect(existsSync(join(turnB, "owner.json"))).toBe(true);
    expect(readState(neighbour.repo, runKey).status).toBe("prepared");

    writeFileSync(join(barrierB, "before-work-root.release"), "go\n");
    const finishedB = await withTimeout(runningB.done, 15000, "clone B completion");
    childB = undefined;
    expect(finishedB.code).toBe(0);
    expect(finishedB.stderr).toBe("");
    expect(field(finishedB.stdout, "status")).toBe("ok");
    expect(readState(neighbour.repo, runKey).status).toBe("completed");
    expect(existsSync(turnB)).toBe(false);
    expect(existsSync(field(finishedB.stdout, "evidence"))).toBe(true);
    expect(worktreeCount(neighbour.repo)).toBe(1);
  } finally {
    writeFileSync(join(barrierB, "before-work-root.release"), "go\n");
    killHard(childA);
    killHard(childB);
    rmSync(alternateTmp, { recursive: true, force: true });
    rmSync(barrierA, { recursive: true, force: true });
    rmSync(barrierB, { recursive: true, force: true });
    neighbour.cleanup();
    fixture.cleanup();
  }
});

test("a persisted work root or workspace outside the run root is refused without removing anything", () => {
  const fixture = makeFixture();
  const neighbour = mkdtempSync(join(tmpdir(), "patrol-neighbour-"));
  try {
    const first = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(first.code).toBe(0);
    const runKey = field(first.stdout, "run");
    const marker = join(neighbour, "keep.txt");
    writeFileSync(marker, "keep\n", "utf8");
    mkdirSync(join(neighbour, "workspace"));
    writeFileSync(join(neighbour, "workspace", "keep.txt"), "keep\n", "utf8");
    const original = readState(fixture.repo, runKey);

    writeState(fixture.repo, runKey, {
      ...original,
      status: "running",
      cause: null,
      controllerPid: null,
      childPid: null,
      workspace: join(neighbour, "workspace"),
      workRoot: neighbour,
      effect: null,
    });
    const wrongRoot = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(wrongRoot.code).toBe(1);
    expect(wrongRoot.stdout).toBe("");
    expect(wrongRoot.stderr).toContain("error: state:");
    expect(readFileSync(marker, "utf8")).toBe("keep\n");
    expect(readFileSync(join(neighbour, "workspace", "keep.txt"), "utf8")).toBe("keep\n");
    expect(readState(fixture.repo, runKey).status).toBe("running");

    const expectedTurn = join(turnRootOf(fixture.repo), runKey);
    writeState(fixture.repo, runKey, {
      ...original,
      status: "running",
      cause: null,
      controllerPid: null,
      childPid: null,
      workspace: join(neighbour, "workspace"),
      workRoot: expectedTurn,
      effect: null,
    });
    const wrongWorkspace = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(wrongWorkspace.code).toBe(1);
    expect(wrongWorkspace.stdout).toBe("");
    expect(wrongWorkspace.stderr).toContain("error: state:");
    expect(existsSync(neighbour)).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("keep\n");
  } finally {
    rmSync(neighbour, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test("missing, invalid or symlinked owner evidence and symlinked entries are refused without removal", async () => {
  const fixture = makeFixture();
  const barrier = mkdtempSync(join(tmpdir(), "patrol-barrier-owner-"));
  const outside = mkdtempSync(join(tmpdir(), "patrol-owner-outside-"));
  let controller: ChildProcess | undefined;
  try {
    const running = startCli(
      ["run", "--repo", fixture.repo, "--card", fixture.card],
      barrierEnv(barrier),
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "before-work-root.ready")),
      "barrier ready marker",
    );
    const runKey = singleRunKey(fixture.repo);
    const turnDir = join(turnRootOf(fixture.repo), runKey);
    const ownerFile = join(turnDir, "owner.json");
    const sentinel = join(turnDir, "keep.txt");
    writeFileSync(sentinel, "keep\n", "utf8");
    killHard(controller);
    await withTimeout(running.done, 5000, "controller hard kill");
    controller = undefined;

    rmSync(ownerFile);
    const missing = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("error: state:");
    expect(missing.stderr).toContain("owner");
    expect(readFileSync(sentinel, "utf8")).toBe("keep\n");
    expect(readState(fixture.repo, runKey).status).toBe("prepared");

    writeFileSync(ownerFile, "{not json\n", "utf8");
    const unreadable = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(unreadable.code).toBe(1);
    expect(unreadable.stderr).toContain("error: state:");
    expect(readFileSync(sentinel, "utf8")).toBe("keep\n");
    expect(readState(fixture.repo, runKey).status).toBe("prepared");

    writeFileSync(
      ownerFile,
      JSON.stringify({ schema: "turn-owner/1", run: "another-run", repo: gitDirOf(fixture.repo) }),
      "utf8",
    );
    const invalid = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("error: state:");
    expect(readFileSync(sentinel, "utf8")).toBe("keep\n");
    expect(readState(fixture.repo, runKey).status).toBe("prepared");

    const outsideOwner = join(outside, "owner.json");
    writeFileSync(outsideOwner, "{}\n", "utf8");
    rmSync(ownerFile);
    symlinkSync(outsideOwner, ownerFile);
    const symlinkOwner = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(symlinkOwner.code).toBe(1);
    expect(symlinkOwner.stderr).toContain("error: state:");
    expect(readFileSync(outsideOwner, "utf8")).toBe("{}\n");
    expect(readFileSync(sentinel, "utf8")).toBe("keep\n");
    expect(readState(fixture.repo, runKey).status).toBe("prepared");

    const moved = join(outside, "moved-turn");
    renameSync(turnDir, moved);
    symlinkSync(moved, turnDir);
    const symlinkEntry = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(symlinkEntry.code).toBe(1);
    expect(symlinkEntry.stderr).toContain("error: state:");
    expect(readFileSync(join(moved, "keep.txt"), "utf8")).toBe("keep\n");
    expect(readState(fixture.repo, runKey).status).toBe("prepared");
  } finally {
    killHard(controller);
    rmSync(outside, { recursive: true, force: true });
    rmSync(barrier, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test("a symlinked turn root is refused without touching its target", () => {
  const fixture = makeFixture();
  const outside = mkdtempSync(join(tmpdir(), "patrol-root-outside-"));
  try {
    const target = join(outside, "target");
    mkdirSync(target);
    const marker = join(target, "keep.txt");
    writeFileSync(marker, "keep\n", "utf8");
    const patrolDir = join(gitDirOf(fixture.repo), "patrol");
    mkdirSync(patrolDir, { recursive: true, mode: 0o700 });
    symlinkSync(target, join(patrolDir, "turns"));

    const result = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: state:");
    expect(readFileSync(marker, "utf8")).toBe("keep\n");
    expect(readdirSync(target)).toEqual(["keep.txt"]);
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test("a pre-existing barrier marker fails the run without truncating it and rolls back the acquired turn directory", () => {
  const fixture = makeFixture();
  const barrier = mkdtempSync(join(tmpdir(), "patrol-barrier-fail-"));
  try {
    const ready = join(barrier, "before-work-root.ready");
    writeFileSync(ready, "preexisting\n", "utf8");
    const result = runCliSync(
      ["run", "--repo", fixture.repo, "--card", fixture.card],
      barrierEnv(barrier),
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: state:");
    expect(result.stderr).toContain("barrier");
    expect(readFileSync(ready, "utf8")).toBe("preexisting\n");
    const runKey = singleRunKey(fixture.repo);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("failed");
    expect(state.cause).toContain("barrier");
    expect(state.workRoot).toBeNull();
    expect(state.workspace).toBeNull();
    expect(existsSync(join(turnRootOf(fixture.repo), runKey))).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    rmSync(barrier, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test("a non-private barrier directory is refused without leaving a turn directory behind", () => {
  const fixture = makeFixture();
  const barrier = mkdtempSync(join(tmpdir(), "patrol-barrier-public-"));
  try {
    chmodSync(barrier, 0o755);
    const result = runCliSync(
      ["run", "--repo", fixture.repo, "--card", fixture.card],
      barrierEnv(barrier),
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: state:");
    expect(result.stderr).toContain("barrier");
    const runKey = singleRunKey(fixture.repo);
    expect(readState(fixture.repo, runKey).status).toBe("failed");
    expect(existsSync(join(turnRootOf(fixture.repo), runKey))).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    chmodSync(barrier, 0o700);
    rmSync(barrier, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test("a completed run removes only its own worktree and preserves an unrelated prunable worktree", () => {
  const fixture = makeFixture();
  const foreignWt = join(realpathSync(fixture.root), "foreign-wt");
  try {
    mustGit(fixture.repo, ["worktree", "add", "--detach", "--quiet", foreignWt, fixture.base]);
    rmSync(foreignWt, { recursive: true, force: true });
    const foreignMetadata = readdirSync(join(gitDirOf(fixture.repo), "worktrees"));
    expect(foreignMetadata.length).toBe(1);

    const result = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(result.code).toBe(0);
    expect(field(result.stdout, "status")).toBe("ok");
    const runKey = field(result.stdout, "run");
    expect(existsSync(join(turnRootOf(fixture.repo), runKey))).toBe(false);
    expect(mustGit(fixture.repo, ["worktree", "list", "--porcelain"])).toContain(
      `worktree ${foreignWt}`,
    );
    expect(readdirSync(join(gitDirOf(fixture.repo), "worktrees"))).toEqual(foreignMetadata);
    expect(worktreeCount(fixture.repo)).toBe(2);
  } finally {
    fixture.cleanup();
  }
});

test("an uninventoriable turn root refuses recovery without changing state or removing the run directory", async () => {
  const fixture = makeFixture();
  const barrier = mkdtempSync(join(tmpdir(), "patrol-barrier-inventory-"));
  let controller: ChildProcess | undefined;
  const root = turnRootOf(fixture.repo);
  try {
    const running = startCli(
      ["run", "--repo", fixture.repo, "--card", fixture.card],
      barrierEnv(barrier),
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "before-work-root.ready")),
      "barrier ready marker",
    );
    const runKey = singleRunKey(fixture.repo);
    const turnDir = join(root, runKey);
    writeFileSync(join(turnDir, "keep.txt"), "keep\n", "utf8");
    killHard(controller);
    await withTimeout(running.done, 5000, "controller hard kill");
    controller = undefined;
    chmodSync(root, 0o000);

    const result = runCliSync(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: state:");
    expect(result.stderr).toContain("inventor");
    chmodSync(root, 0o700);
    expect(readState(fixture.repo, runKey).status).toBe("prepared");
    expect(existsSync(turnDir)).toBe(true);
    expect(readFileSync(join(turnDir, "keep.txt"), "utf8")).toBe("keep\n");
  } finally {
    chmodSync(root, 0o700);
    killHard(controller);
    rmSync(barrier, { recursive: true, force: true });
    fixture.cleanup();
  }
});
