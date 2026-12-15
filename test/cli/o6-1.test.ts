import { expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import { parseResult, type TaskIdentity } from "../../packages/core/src/result.ts";
import { EXTERNAL_CREDENTIAL_ENV } from "../../packages/harness/src/http-transport.ts";

const repoRoot = join(import.meta.dir, "../..");
const cliPath = join(repoRoot, "apps/cli/src/main.ts");
const BRIEF = "Add a deterministic note.";
const ALLOW = ["patrol-note.md"];
const BARRIER_ENV = "PATROL_TEST_BARRIER_DIR";
const CANCELLED_CAUSE = "cancelled while waiting external response";

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  delete env[EXTERNAL_CREDENTIAL_ENV];
  delete env[BARRIER_ENV];
  return env;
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
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "patrol-o61-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  mustGit(repo, ["init", "-q"]);
  mustGit(repo, ["config", "user.name", "Patrol Test"]);
  mustGit(repo, ["config", "user.email", "patrol-test@example.invalid"]);
  writeFileSync(join(repo, "README.md"), "# Fixture\n", "utf8");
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

function taskFor(fixture: Fixture): TaskIdentity {
  const id = createHash("sha256").update(`${fixture.base}\n${BRIEF}`).digest("hex").slice(0, 16);
  return { id, base: fixture.base, candidate: "fake-1" };
}

function validResult(
  task: TaskIdentity,
  message = "The note is accurate.",
): Record<string, unknown> {
  return {
    schema: "result/1",
    task: { ...task },
    candidate: task.candidate,
    category: "review",
    score: 4,
    findings: [
      {
        path: "patrol-note.md",
        line: 1,
        severity: "non-blocking",
        message,
      },
    ],
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | null;
  bodyText: string;
  body: unknown;
}

interface Stub {
  requests: RecordedRequest[];
  url: string;
  port: string;
  stop: () => void;
}

function startStub(handler: (request: RecordedRequest) => Response | Promise<Response>): Stub {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const bodyText = await request.text();
      let body: unknown = null;
      try {
        body = JSON.parse(bodyText);
      } catch {
        body = null;
      }
      const recorded: RecordedRequest = {
        method: request.method,
        url: request.url,
        authorization: request.headers.get("authorization"),
        bodyText,
        body,
      };
      requests.push(recorded);
      return await handler(recorded);
    },
  });
  const port = String(server.port);
  return {
    requests,
    port,
    url: `http://127.0.0.1:${port}/v1/review`,
    stop: () => server.stop(true),
  };
}

function validStubHandler(request: RecordedRequest): Response {
  const body = request.body as { task?: TaskIdentity } | null;
  if (body?.task === undefined) return jsonResponse({ error: "missing task" }, 400);
  return jsonResponse(validResult(body.task));
}

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[EXTERNAL_CREDENTIAL_ENV];
  delete env[BARRIER_ENV];
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function externalArgs(fixture: Fixture, url: string, extra: string[] = []): string[] {
  return [
    "run",
    "--repo",
    fixture.repo,
    "--card",
    fixture.card,
    "--executor",
    "external",
    "--url",
    url,
    ...extra,
  ];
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
  const done = new Promise<CliResult>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

function startExternal(
  fixture: Fixture,
  url: string,
  env: NodeJS.ProcessEnv,
  extra: string[] = [],
): { child: ChildProcess; done: Promise<CliResult> } {
  return startCli(externalArgs(fixture, url, extra), env);
}

async function runExternal(
  fixture: Fixture,
  url: string,
  env: NodeJS.ProcessEnv,
  extra: string[] = [],
): Promise<CliResult> {
  const running = startExternal(fixture, url, env, extra);
  return await running.done;
}

function abandonArgs(fixture: Fixture, runKey: string, attestation: string): string[] {
  return ["abandon", "--repo", fixture.repo, "--run", runKey, "--attest", attestation];
}

async function runAbandon(
  fixture: Fixture,
  runKey: string,
  attestation: string,
  env: NodeJS.ProcessEnv = testEnv(),
): Promise<CliResult> {
  const running = startCli(abandonArgs(fixture, runKey, attestation), env);
  return await running.done;
}

function field(output: string, name: string): string {
  const line = output.split("\n").find((entry) => entry.startsWith(`${name}: `));
  if (line === undefined) throw new Error(`missing field: ${name}`);
  return line.slice(name.length + 2).trim();
}

function killHard(child: ChildProcess | undefined): void {
  if (child?.pid === undefined) return;
  try {
    process.kill(child.pid, "SIGKILL");
  } catch {
    return;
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

async function waitFor(predicate: () => boolean, label: string, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function gitDirOf(repo: string): string {
  return realpathSync(mustGit(repo, ["rev-parse", "--absolute-git-dir"]).trim());
}

function runsRootOf(repo: string): string {
  return join(gitDirOf(repo), "patrol", "runs");
}

function turnDirOf(repo: string, runKey: string): string {
  return join(gitDirOf(repo), "patrol", "turns", runKey);
}

function abandonedRecordPath(repo: string, runKey: string): string {
  return join(gitDirOf(repo), "patrol", "abandoned", `${runKey}.json`);
}

function singleRunKey(repo: string): string {
  const root = runsRootOf(repo);
  const entries = existsSync(root)
    ? readdirSync(root).filter((name) => existsSync(join(root, name, "state.json")))
    : [];
  if (entries.length !== 1) throw new Error(`expected one run, found ${entries.length}`);
  return entries[0] as string;
}

function runDirOf(repo: string, runKey: string): string {
  return join(runsRootOf(repo), runKey);
}

interface StateView {
  schema: string;
  status: string;
  cause: string | null;
  controllerPid: number | null;
  childPid: number | null;
  workspace: string | null;
  workRoot: string | null;
  effect: unknown;
  result: unknown;
}

function readState(repo: string, runKey: string): StateView {
  return JSON.parse(readFileSync(join(runDirOf(repo, runKey), "state.json"), "utf8")) as StateView;
}

function readRawState(repo: string, runKey: string): string {
  return readFileSync(join(runDirOf(repo, runKey), "state.json"), "utf8");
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

function writePhaseRecord(
  repo: string,
  runKey: string,
  record: PhaseView | Record<string, unknown>,
): void {
  writeFileSync(
    join(runDirOf(repo, runKey), "phase.json"),
    `${JSON.stringify(record, null, 2)}\n`,
    "utf8",
  );
}

function readProof(repo: string, runKey: string): ProofView | null {
  const file = join(runDirOf(repo, runKey), "turn-proof.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as ProofView;
}

function resultFilePath(repo: string, runKey: string): string {
  return join(runDirOf(repo, runKey), "executor-result.json");
}

function worktreeCount(repo: string): number {
  return mustGit(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
}

function branchExists(repo: string, runKey: string): boolean {
  return (
    git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/patrol/${runKey}`]).status === 0
  );
}

function makeBarrier(): string {
  return mkdtempSync(join(tmpdir(), "patrol-o61-barrier-"));
}

function releaseBarrier(barrier: string, ...names: string[]): void {
  for (const name of names) {
    writeFileSync(join(barrier, `${name}.release`), "go\n");
  }
}

function barrierEnv(barrier: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return testEnv({ [BARRIER_ENV]: barrier, ...extra });
}

async function killAtBarrier(
  fixture: Fixture,
  stub: Stub,
  barrier: string,
  ready: string,
  passFirst: string[],
): Promise<{ runKey: string; runDir: string; proof: ProofView }> {
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  releaseBarrier(barrier, ...passFirst);
  const running = startExternal(
    fixture,
    stub.url,
    barrierEnv(barrier, { [EXTERNAL_CREDENTIAL_ENV]: secret }),
    ["--timeout-ms", "5000"],
  );
  let controller: ChildProcess | undefined = running.child;
  try {
    await waitFor(() => existsSync(join(barrier, `${ready}.ready`)), `${ready} barrier`);
    const runKey = singleRunKey(fixture.repo);
    const proof = readProof(fixture.repo, runKey);
    expect(proof).not.toBeNull();
    killHard(controller);
    await running.done;
    controller = undefined;
    return { runKey, runDir: runDirOf(fixture.repo, runKey), proof: proof as ProofView };
  } finally {
    killHard(controller);
  }
}

test("SIGINT during a slow external POST interrupts with the fixed cause, no retry and no stuck executor-invoke", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const deferred: { release: (() => void) | undefined } = { release: undefined };
  const stub = startStub((request) => {
    const body = request.body as { task?: TaskIdentity } | null;
    return new Promise<Response>((resolve) => {
      deferred.release = () => {
        resolve(
          body?.task === undefined
            ? jsonResponse({ error: "missing task" }, 400)
            : jsonResponse(validResult(body.task)),
        );
      };
    });
  });
  let controller: ChildProcess | undefined;
  try {
    const started = startExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "5000"],
    );
    controller = started.child;
    await waitFor(() => stub.requests.length === 1, "HTTP request in flight");
    const runKey = singleRunKey(fixture.repo);
    await waitFor(
      () =>
        existsSync(join(runDirOf(fixture.repo, runKey), "state.json")) &&
        readPhase(fixture.repo, runKey)?.phase === "executor-invoke",
      "executor-invoke phase",
    );
    const before = Date.now();
    controller.kill("SIGINT");
    const result = await withTimeout(started.done, 4000, "cancelled CLI exit");
    controller = undefined;
    expect(Date.now() - before).toBeLessThan(3000);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(field(result.stdout, "status")).toBe("interrupted");
    expect(field(result.stdout, "cause")).toBe(CANCELLED_CAUSE);
    expect(result.stdout).not.toContain("result:");
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);
    expect(stub.requests).toHaveLength(1);

    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("interrupted");
    expect(state.cause).toBe(CANCELLED_CAUSE);
    expect(state.result).toBeNull();
    expect(state.effect).toBeNull();
    expect(state.childPid).toBeNull();
    expect(existsSync(join(runDirOf(fixture.repo, runKey), "state.json"))).toBe(true);
    expect(existsSync(join(runDirOf(fixture.repo, runKey), "phase.json"))).toBe(false);
    expect(existsSync(join(runDirOf(fixture.repo, runKey), "turn-proof.json"))).toBe(false);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(existsSync(join(runDirOf(fixture.repo, runKey), "executor-result.json"))).toBe(false);
    expect(existsSync(join(runDirOf(fixture.repo, runKey), "effect"))).toBe(false);
    expect(branchExists(fixture.repo, runKey)).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
    expect(readRawState(fixture.repo, runKey)).not.toContain(secret);
    expect(readRawState(fixture.repo, runKey)).not.toContain(stub.url);

    const reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("interrupted");
    expect(field(reopened.stdout, "cause")).toBe(CANCELLED_CAUSE);
    expect(stub.requests).toHaveLength(1);
  } finally {
    deferred.release?.();
    killHard(controller);
    stub.stop();
    fixture.cleanup();
  }
}, 20000);

test("SIGINT before the POST starts interrupts without calling HTTP", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  let controller: ChildProcess | undefined;
  try {
    releaseBarrier(
      barrier,
      "before-work-root",
      "after-executor-invoke",
      "after-executor-result",
      "after-executor-response",
    );
    const running = startExternal(
      fixture,
      stub.url,
      barrierEnv(barrier, { [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "5000"],
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "before-executor-invoke.ready")),
      "before-executor-invoke barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    controller.kill("SIGINT");
    writeFileSync(join(barrier, "before-executor-invoke.release"), "go\n");
    const result = await withTimeout(running.done, 5000, "cancelled-before-start exit");
    controller = undefined;
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(field(result.stdout, "status")).toBe("interrupted");
    expect(field(result.stdout, "cause")).toBe(CANCELLED_CAUSE);
    expect(stub.requests).toHaveLength(0);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("interrupted");
    expect(state.result).toBeNull();
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    expect(readProof(fixture.repo, runKey)).toBeNull();
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(existsSync(join(runDirOf(fixture.repo, runKey), "state.json"))).toBe(true);
  } finally {
    killHard(controller);
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 20000);

test("SIGINT after executor-responded is published completes to reviewed", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  let controller: ChildProcess | undefined;
  try {
    releaseBarrier(
      barrier,
      "before-work-root",
      "before-executor-invoke",
      "after-executor-invoke",
      "after-executor-result",
    );
    const running = startExternal(
      fixture,
      stub.url,
      barrierEnv(barrier, { [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "5000"],
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "after-executor-response.ready")),
      "after-executor-response barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-responded");
    expect(existsSync(resultFilePath(fixture.repo, runKey))).toBe(true);
    controller.kill("SIGINT");
    writeFileSync(join(barrier, "after-executor-response.release"), "go\n");
    const result = await withTimeout(running.done, 5000, "post-responded SIGINT exit");
    controller = undefined;
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(field(result.stdout, "status")).toBe("reviewed");
    expect(field(result.stdout, "reused")).toBe("false");
    expect(parseResult(taskFor(fixture), JSON.parse(field(result.stdout, "result"))).category).toBe(
      "review",
    );
    expect(stub.requests).toHaveLength(1);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("reviewed");
    expect(state.effect).toBeNull();
    expect(state.result).not.toBeNull();
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    expect(readProof(fixture.repo, runKey)).toBeNull();
    expect(existsSync(resultFilePath(fixture.repo, runKey))).toBe(false);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
  } finally {
    killHard(controller);
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 20000);

test("kill with a valid executor-result.json and phase still executor-invoke completes reviewed with zero extra HTTP", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  try {
    const { runKey, runDir } = await killAtBarrier(
      fixture,
      stub,
      barrier,
      "after-executor-result",
      ["before-work-root", "before-executor-invoke", "after-executor-invoke"],
    );
    expect(stub.requests).toHaveLength(1);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-invoke");
    expect(existsSync(join(runDir, "executor-result.json"))).toBe(true);
    expect(readState(fixture.repo, runKey).status).toBe("running");
    expect(readState(fixture.repo, runKey).result).toBeNull();
    expect(existsSync(join(turnDirOf(fixture.repo, runKey), "owner.json"))).toBe(true);

    const reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(0);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("reviewed");
    expect(field(reopened.stdout, "reused")).toBe("true");
    expect(
      parseResult(taskFor(fixture), JSON.parse(field(reopened.stdout, "result"))).category,
    ).toBe("review");
    expect(stub.requests).toHaveLength(1);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("reviewed");
    expect(state.effect).toBeNull();
    expect(state.result).not.toBeNull();
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    expect(readProof(fixture.repo, runKey)).toBeNull();
    expect(existsSync(join(runDir, "executor-result.json"))).toBe(false);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(secret.length).toBeGreaterThan(0);
  } finally {
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 20000);

test("executor-responded and executor-invoke refuse missing or invalid result files and preserve everything", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  try {
    const { runKey, runDir } = await killAtBarrier(
      fixture,
      stub,
      barrier,
      "after-executor-response",
      [
        "before-work-root",
        "before-executor-invoke",
        "after-executor-invoke",
        "after-executor-result",
      ],
    );
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-responded");
    const resultFile = join(runDir, "executor-result.json");
    const validText = readFileSync(resultFile, "utf8");
    const before = readRawState(fixture.repo, runKey);

    rmSync(resultFile);
    let reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("executor-responded");
    expect(readRawState(fixture.repo, runKey)).toBe(before);
    expect(stub.requests).toHaveLength(1);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-responded");

    writeFileSync(resultFile, "{not json\n", "utf8");
    reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(readRawState(fixture.repo, runKey)).toBe(before);
    expect(stub.requests).toHaveLength(1);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);

    const invalid = JSON.parse(validText) as Record<string, unknown>;
    invalid.category = "deliver";
    writeFileSync(resultFile, `${JSON.stringify(invalid)}\n`, "utf8");
    reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(readRawState(fixture.repo, runKey)).toBe(before);
    expect(stub.requests).toHaveLength(1);
    expect(readState(fixture.repo, runKey).status).toBe("running");

    writeFileSync(resultFile, validText, "utf8");
    reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(0);
    expect(field(reopened.stdout, "status")).toBe("reviewed");
    expect(stub.requests).toHaveLength(1);
    expect(readState(fixture.repo, runKey).status).toBe("reviewed");
    expect(secret.length).toBeGreaterThan(0);
  } finally {
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 25000);

test("executor-invoke with an invalid result file still refuses without a re-POST", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  try {
    const { runKey, runDir } = await killAtBarrier(
      fixture,
      stub,
      barrier,
      "after-executor-result",
      ["before-work-root", "before-executor-invoke", "after-executor-invoke"],
    );
    const resultFile = join(runDir, "executor-result.json");
    const invalid = JSON.parse(readFileSync(resultFile, "utf8")) as Record<string, unknown>;
    const findings = invalid.findings as Array<Record<string, unknown>>;
    delete findings[0]?.path;
    writeFileSync(resultFile, `${JSON.stringify(invalid)}\n`, "utf8");
    const before = readRawState(fixture.repo, runKey);

    const reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("executor-invoke");
    expect(stub.requests).toHaveLength(1);
    expect(readRawState(fixture.repo, runKey)).toBe(before);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-invoke");
    expect(existsSync(resultFile)).toBe(true);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(secret.length).toBeGreaterThan(0);
  } finally {
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 20000);

test("abandon in executor-invoke writes abandoned/1, removes the run and turn, prints the attestation cause and allows a new POST with a new nonce", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const attestationSecret = `ghp_${randomBytes(18).toString("hex")}`;
  const attestation = `operator checked no local process ${attestationSecret}`;
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  const psShim = join(fixture.root, "ps-shim");
  const psLog = join(fixture.root, "ps-called");
  mkdirSync(psShim);
  writeFileSync(join(psShim, "ps"), `#!/bin/sh\necho called >> "${psLog}"\nexit 99\n`, "utf8");
  spawnSync("chmod", ["755", join(psShim, "ps")]);
  try {
    const { runKey, proof } = await killAtBarrier(fixture, stub, barrier, "after-executor-invoke", [
      "before-work-root",
      "before-executor-invoke",
    ]);
    expect(stub.requests).toHaveLength(0);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-invoke");
    const recordPath = abandonedRecordPath(fixture.repo, runKey);
    expect(existsSync(recordPath)).toBe(false);

    const abandon = await runAbandon(
      fixture,
      runKey,
      attestation,
      testEnv({ PATH: `${psShim}:${process.env.PATH ?? ""}` }),
    );
    expect(abandon.code).toBe(1);
    expect(abandon.stderr).toBe("");
    expect(field(abandon.stdout, "status")).toBe("interrupted");
    expect(field(abandon.stdout, "run")).toBe(runKey);
    expect(field(abandon.stdout, "cause")).toBe("abandoned by operator");
    expect(abandon.stdout).not.toContain(attestationSecret);
    expect(abandon.stderr).not.toContain(attestationSecret);
    expect(existsSync(psLog)).toBe(false);
    expect(existsSync(runDirOf(fixture.repo, runKey))).toBe(false);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(existsSync(recordPath)).toBe(true);
    const recordText = readFileSync(recordPath, "utf8");
    const record = JSON.parse(recordText) as Record<string, unknown>;
    expect(record.schema).toBe("abandoned/1");
    expect(record.run).toBe(runKey);
    expect(record.cause).toBe("abandoned by operator");
    expect(typeof record.at).toBe("string");
    expect(Number.isFinite(Date.parse(record.at as string))).toBe(true);
    expect(record.attestationSha256).toBe(
      createHash("sha256").update(attestation, "utf8").digest("hex"),
    );
    expect(Object.keys(record).sort()).toEqual([
      "at",
      "attestationSha256",
      "cause",
      "run",
      "schema",
    ]);
    expect(recordText).not.toContain(attestation);
    expect(recordText).not.toContain(attestationSecret);
    expect(recordText).not.toContain(fixture.root);
    expect(stub.requests).toHaveLength(0);

    const barrier2 = makeBarrier();
    releaseBarrier(
      barrier2,
      "before-work-root",
      "after-executor-invoke",
      "after-executor-result",
      "after-executor-response",
    );
    const next = startExternal(
      fixture,
      stub.url,
      barrierEnv(barrier2, { [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "5000"],
    );
    let controller: ChildProcess | undefined = next.child;
    try {
      await waitFor(
        () => existsSync(join(barrier2, "before-executor-invoke.ready")),
        "next run before-executor-invoke barrier",
      );
      const nextKey = singleRunKey(fixture.repo);
      expect(nextKey).toBe(runKey);
      const nextProof = readProof(fixture.repo, runKey);
      expect(nextProof).not.toBeNull();
      expect(nextProof?.nonce).not.toBe(proof.nonce);
      writeFileSync(join(barrier2, "before-executor-invoke.release"), "go\n");
      const result = await withTimeout(next.done, 8000, "next run completion");
      controller = undefined;
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(field(result.stdout, "status")).toBe("reviewed");
      expect(stub.requests).toHaveLength(1);
      expect(readState(fixture.repo, runKey).status).toBe("reviewed");
      expect(existsSync(recordPath)).toBe(true);
    } finally {
      killHard(controller);
      rmSync(barrier2, { recursive: true, force: true });
    }
  } finally {
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 25000);

test("abandon in the phase-ENOENT window succeeds and a temp result file does not block it", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const attestation = "operator verified pre-phase window";
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  try {
    const { runKey, runDir } = await killAtBarrier(
      fixture,
      stub,
      barrier,
      "before-executor-invoke",
      ["before-work-root"],
    );
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    expect(readProof(fixture.repo, runKey)).not.toBeNull();
    expect(readState(fixture.repo, runKey).status).toBe("running");
    expect(existsSync(join(turnDirOf(fixture.repo, runKey), "owner.json"))).toBe(true);
    const tempResult = join(runDir, ".executor-result.json.999.tmp");
    writeFileSync(tempResult, `${JSON.stringify(validResult(taskFor(fixture)))}\n`, "utf8");

    const abandon = await runAbandon(fixture, runKey, attestation);
    expect(abandon.code).toBe(1);
    expect(abandon.stderr).toBe("");
    expect(field(abandon.stdout, "status")).toBe("interrupted");
    expect(field(abandon.stdout, "cause")).toBe("abandoned by operator");
    expect(abandon.stdout).not.toContain(attestation);
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(existsSync(abandonedRecordPath(fixture.repo, runKey))).toBe(true);
    expect(stub.requests).toHaveLength(0);

    const next = await runExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "2000"],
    );
    expect(next.code).toBe(0);
    expect(field(next.stdout, "status")).toBe("reviewed");
    expect(stub.requests).toHaveLength(1);
    expect(readState(fixture.repo, runKey).status).toBe("reviewed");
  } finally {
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 25000);

test("abandon requires a non-empty attestation and refuses without writing or deleting anything", async () => {
  const fixture = makeFixture();
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  try {
    const { runKey, runDir } = await killAtBarrier(
      fixture,
      stub,
      barrier,
      "after-executor-invoke",
      ["before-work-root", "before-executor-invoke"],
    );
    const stateBefore = readRawState(fixture.repo, runKey);
    const phaseBefore = readFileSync(join(runDir, "phase.json"), "utf8");
    const recordPath = abandonedRecordPath(fixture.repo, runKey);

    const missing = await runAbandon(fixture, runKey, "");
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("--attest");
    const whitespace = await runAbandon(fixture, runKey, "   ");
    expect(whitespace.code).not.toBe(0);
    expect(whitespace.stderr).toContain("--attest");

    const withoutFlag = await startCli(
      ["abandon", "--repo", fixture.repo, "--run", runKey],
      testEnv(),
    ).done;
    expect(withoutFlag.code).not.toBe(0);
    expect(withoutFlag.stderr).toContain("--attest");

    expect(existsSync(recordPath)).toBe(false);
    expect(readRawState(fixture.repo, runKey)).toBe(stateBefore);
    expect(readFileSync(join(runDir, "phase.json"), "utf8")).toBe(phaseBefore);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(existsSync(join(turnDirOf(fixture.repo, runKey), "owner.json"))).toBe(true);
    expect(stub.requests).toHaveLength(0);
  } finally {
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 20000);

test("abandon refuses a live controller without signaling and without changing anything", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  let controller: ChildProcess | undefined;
  try {
    releaseBarrier(barrier, "before-work-root", "before-executor-invoke");
    const running = startExternal(
      fixture,
      stub.url,
      barrierEnv(barrier, { [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "5000"],
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "after-executor-invoke.ready")),
      "after-executor-invoke barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const state = readState(fixture.repo, runKey);
    const controllerPid = controller.pid ?? -1;
    expect(state.controllerPid).toBe(controllerPid);
    expect(isAlive(controllerPid)).toBe(true);
    const stateBefore = readRawState(fixture.repo, runKey);
    const abandon = await runAbandon(fixture, runKey, "operator attested but controller alive");
    expect(abandon.code).toBe(1);
    expect(abandon.stdout).toBe("");
    expect(abandon.stderr).toContain("error: state:");
    expect(abandon.stderr).toContain("controller is still alive");
    expect(existsSync(abandonedRecordPath(fixture.repo, runKey))).toBe(false);
    expect(readRawState(fixture.repo, runKey)).toBe(stateBefore);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-invoke");
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(isAlive(controllerPid)).toBe(true);
    expect(stub.requests).toHaveLength(0);
    killHard(controller);
    await running.done;
    controller = undefined;
  } finally {
    killHard(controller);
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 20000);

test("abandon refuses prohibited phases, prepared, recorded child, invalid proof/nonce/owner and valid results without altering anything", async () => {
  const cases: Array<{
    name: string;
    prepare: (fixture: Fixture, runKey: string, runDir: string) => void;
    expect: string;
    killBarrier?: { ready: string; passFirst: string[] };
    expectRequests?: number;
  }> = [
    {
      name: "phase worktree-pre",
      prepare: (fixture, runKey) => {
        const proof = readProof(fixture.repo, runKey) as ProofView;
        writePhaseRecord(fixture.repo, runKey, {
          schema: "phase/1",
          runKey,
          nonce: proof.nonce,
          phase: "worktree-pre",
        });
      },
      expect: "run phase worktree-pre is not eligible",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "phase worktree-done",
      prepare: (fixture, runKey) => {
        const proof = readProof(fixture.repo, runKey) as ProofView;
        writePhaseRecord(fixture.repo, runKey, {
          schema: "phase/1",
          runKey,
          nonce: proof.nonce,
          phase: "worktree-done",
        });
      },
      expect: "run phase worktree-done is not eligible",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "phase worktree-invoke",
      prepare: (fixture, runKey) => {
        const proof = readProof(fixture.repo, runKey) as ProofView;
        writePhaseRecord(fixture.repo, runKey, {
          schema: "phase/1",
          runKey,
          nonce: proof.nonce,
          phase: "worktree-invoke",
        });
      },
      expect: "run phase worktree-invoke is not eligible",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "phase spawn-attempted",
      prepare: (fixture, runKey) => {
        const proof = readProof(fixture.repo, runKey) as ProofView;
        writePhaseRecord(fixture.repo, runKey, {
          schema: "phase/1",
          runKey,
          nonce: proof.nonce,
          phase: "spawn-attempted",
        });
      },
      expect: "run phase spawn-attempted is not eligible",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "phase executor-responded",
      prepare: (fixture, runKey) => {
        const proof = readProof(fixture.repo, runKey) as ProofView;
        writePhaseRecord(fixture.repo, runKey, {
          schema: "phase/1",
          runKey,
          nonce: proof.nonce,
          phase: "executor-responded",
        });
      },
      expect: "run phase executor-responded is not eligible",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "phase invalid json",
      prepare: (_fixture, _runKey, runDir) => {
        writeFileSync(join(runDir, "phase.json"), "{not json\n", "utf8");
      },
      expect: "run phase is unreadable",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "unknown phase value",
      prepare: (fixture, runKey) => {
        const proof = readProof(fixture.repo, runKey) as ProofView;
        writePhaseRecord(fixture.repo, runKey, {
          schema: "phase/1",
          runKey,
          nonce: proof.nonce,
          phase: "other",
        });
      },
      expect: "run phase is invalid",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "phase nonce mismatch",
      prepare: (fixture, runKey) => {
        const phase = readPhase(fixture.repo, runKey) as PhaseView;
        writePhaseRecord(fixture.repo, runKey, { ...phase, nonce: "f".repeat(32) });
      },
      expect: "run phase executor-invoke is not eligible",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "prepared state",
      prepare: (_fixture, _runKey, runDir) => {
        const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
          string,
          unknown
        >;
        state.status = "prepared";
        writeFileSync(join(runDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
      },
      expect: "cannot be abandoned",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "recorded childPid",
      prepare: (_fixture, _runKey, runDir) => {
        const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
          string,
          unknown
        >;
        state.childPid = 12345;
        writeFileSync(join(runDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
      },
      expect: "recorded child PID",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "missing turn proof",
      prepare: (_fixture, _runKey, runDir) => {
        rmSync(join(runDir, "turn-proof.json"));
      },
      expect: "turn proof is missing",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "invalid turn proof json",
      prepare: (_fixture, _runKey, runDir) => {
        writeFileSync(join(runDir, "turn-proof.json"), "{not json\n", "utf8");
      },
      expect: "run turn proof is unreadable",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "turn proof of another run",
      prepare: (_fixture, _runKey, runDir) => {
        const proof = JSON.parse(readFileSync(join(runDir, "turn-proof.json"), "utf8")) as Record<
          string,
          unknown
        >;
        proof.runKey = "0".repeat(24);
        writeFileSync(join(runDir, "turn-proof.json"), `${JSON.stringify(proof)}\n`, "utf8");
      },
      expect: "turn proof does not describe this run",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "invalid owner evidence",
      prepare: (fixture, runKey) => {
        rmSync(join(turnDirOf(fixture.repo, runKey), "owner.json"));
      },
      expect: "owner evidence is missing",
      killBarrier: {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      },
    },
    {
      name: "valid executor result blocks abandon in executor-invoke",
      prepare: () => undefined,
      expect: "run has an executor result",
      killBarrier: {
        ready: "after-executor-result",
        passFirst: ["before-work-root", "before-executor-invoke", "after-executor-invoke"],
      },
      expectRequests: 1,
    },
    {
      name: "invalid executor result json is refused",
      prepare: (_fixture, _runKey, runDir) => {
        writeFileSync(join(runDir, "executor-result.json"), "{not json\n", "utf8");
      },
      expect: "external executor result is invalid",
      killBarrier: {
        ready: "after-executor-result",
        passFirst: ["before-work-root", "before-executor-invoke", "after-executor-invoke"],
      },
      expectRequests: 1,
    },
  ];
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  for (const item of cases) {
    const fixture = makeFixture();
    const stub = startStub(validStubHandler);
    const barrier = makeBarrier();
    try {
      const kill = item.killBarrier ?? {
        ready: "after-executor-invoke",
        passFirst: ["before-work-root", "before-executor-invoke"],
      };
      const { runKey, runDir } = await killAtBarrier(
        fixture,
        stub,
        barrier,
        kill.ready,
        kill.passFirst,
      );
      item.prepare(fixture, runKey, runDir);
      const stateBefore = readRawState(fixture.repo, runKey);
      const turnDir = turnDirOf(fixture.repo, runKey);
      const proofFile = join(runDir, "turn-proof.json");
      const proofBefore = existsSync(proofFile) ? readFileSync(proofFile, "utf8") : null;
      const requestsBefore = stub.requests.length;
      const abandon = await runAbandon(fixture, runKey, `attestation for ${item.name}`);
      expect(abandon.code).toBe(1);
      expect(abandon.stdout).toBe("");
      expect(abandon.stderr).toContain("error: state:");
      expect(abandon.stderr).toContain(item.expect);
      expect(abandon.stderr).not.toContain(secret);
      expect(existsSync(abandonedRecordPath(fixture.repo, runKey))).toBe(false);
      expect(readRawState(fixture.repo, runKey)).toBe(stateBefore);
      expect(existsSync(turnDir)).toBe(true);
      expect(existsSync(join(runDir, "phase.json"))).toBe(true);
      expect(existsSync(proofFile)).toBe(proofBefore !== null);
      if (proofBefore !== null) expect(readFileSync(proofFile, "utf8")).toBe(proofBefore);
      expect(stub.requests).toHaveLength(requestsBefore);
    } finally {
      rmSync(barrier, { recursive: true, force: true });
      stub.stop();
      fixture.cleanup();
    }
  }
}, 120000);

test("abandon refuses a bad run key without touching paths outside the run root", async () => {
  const fixture = makeFixture();
  try {
    const result = await runAbandon(fixture, "../outside", "attested");
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: state:");
    expect(result.stderr).toContain("run key is invalid");
    expect(existsSync(join(gitDirOf(fixture.repo), "patrol", "abandoned", "../outside.json"))).toBe(
      false,
    );
  } finally {
    fixture.cleanup();
  }
});

test("a crash after the durable abandoned record makes the next run refuse without HTTP or failed state, and a second abandon finishes cleanup", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const attestation = "operator attested crash recovery";
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  let abandonChild: ChildProcess | undefined;
  try {
    const { runKey, runDir } = await killAtBarrier(
      fixture,
      stub,
      barrier,
      "after-executor-invoke",
      ["before-work-root", "before-executor-invoke"],
    );
    const recordPath = abandonedRecordPath(fixture.repo, runKey);
    const abandon = startCli(abandonArgs(fixture, runKey, attestation), barrierEnv(barrier));
    abandonChild = abandon.child;
    await waitFor(
      () => existsSync(join(barrier, "after-abandon-record.ready")),
      "after-abandon-record barrier",
    );
    expect(existsSync(recordPath)).toBe(true);
    expect(existsSync(runDir)).toBe(true);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(stub.requests).toHaveLength(0);
    killHard(abandonChild);
    await abandon.done;
    abandonChild = undefined;
    const recordBefore = readFileSync(recordPath, "utf8");
    const stateBefore = readRawState(fixture.repo, runKey);

    const blocked = await runExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "5000"],
    );
    expect(blocked.code).toBe(1);
    expect(blocked.stdout).toBe("");
    expect(blocked.stderr).toContain("error: state:");
    expect(stub.requests).toHaveLength(0);
    expect(readRawState(fixture.repo, runKey)).toBe(stateBefore);
    expect(readState(fixture.repo, runKey).status).toBe("running");
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);

    const second = await runAbandon(fixture, runKey, "second attestation completes cleanup");
    expect(second.code).toBe(1);
    expect(second.stderr).toBe("");
    expect(field(second.stdout, "status")).toBe("interrupted");
    expect(field(second.stdout, "cause")).toBe("abandoned by operator");
    expect(stub.requests).toHaveLength(0);
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(existsSync(recordPath)).toBe(true);
    expect(readFileSync(recordPath, "utf8")).toBe(recordBefore);

    const next = await runExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "5000"],
    );
    expect(next.code).toBe(0);
    expect(field(next.stdout, "status")).toBe("reviewed");
    expect(stub.requests).toHaveLength(1);
  } finally {
    killHard(abandonChild);
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
}, 25000);

test("an old in-flight response is discarded and a new POST after abandon produces the new reviewed result", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const oldResponse: { release: (() => void) | undefined } = { release: undefined };
  const stub = startStub((request) => {
    const body = request.body as { task?: TaskIdentity } | null;
    const task = body?.task;
    if (task === undefined) return jsonResponse({ error: "missing task" }, 400);
    if (stub.requests.length === 1) {
      return new Promise<Response>((resolve) => {
        oldResponse.release = () => resolve(jsonResponse(validResult(task, "old response")));
      });
    }
    return jsonResponse(validResult(task, "new response"));
  });
  let controller: ChildProcess | undefined;
  try {
    const first = startExternal(fixture, stub.url, testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }), [
      "--timeout-ms",
      "10000",
    ]);
    controller = first.child;
    await waitFor(() => stub.requests.length === 1, "old request in flight");
    const runKey = singleRunKey(fixture.repo);
    await waitFor(
      () => readPhase(fixture.repo, runKey)?.phase === "executor-invoke",
      "old executor-invoke phase",
    );
    killHard(controller);
    await first.done;
    controller = undefined;
    expect(stub.requests).toHaveLength(1);
    expect(readState(fixture.repo, runKey).status).toBe("running");

    const abandoned = await runAbandon(
      fixture,
      runKey,
      "attested abandon while old response is in flight",
    );
    expect(abandoned.code).toBe(1);
    expect(field(abandoned.stdout, "cause")).toBe("abandoned by operator");
    expect(existsSync(runDirOf(fixture.repo, runKey))).toBe(false);

    const second = await runExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "5000"],
    );
    expect(second.code).toBe(0);
    expect(second.stderr).toBe("");
    expect(field(second.stdout, "status")).toBe("reviewed");
    expect(stub.requests).toHaveLength(2);
    const result = JSON.parse(field(second.stdout, "result")) as {
      findings: Array<{ message: string }>;
    };
    expect(result.findings[0]?.message).toBe("new response");
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("reviewed");
    const stored = state.result as { findings: Array<{ message: string }> };
    expect(stored.findings[0]?.message).toBe("new response");

    oldResponse.release?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stub.requests).toHaveLength(2);
    expect(readState(fixture.repo, runKey).status).toBe("reviewed");
  } finally {
    oldResponse.release?.();
    killHard(controller);
    stub.stop();
    fixture.cleanup();
  }
}, 25000);

test("a leftover executor-responded phase and result file after reviewed are inert", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  try {
    const first = await runExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "2000"],
    );
    expect(first.code).toBe(0);
    expect(field(first.stdout, "status")).toBe("reviewed");
    const runKey = singleRunKey(fixture.repo);
    const runDir = runDirOf(fixture.repo, runKey);
    const stateBefore = readRawState(fixture.repo, runKey);
    const proof = { schema: "turn-proof/1", runKey, nonce: "a".repeat(32) };
    writeFileSync(join(runDir, "turn-proof.json"), `${JSON.stringify(proof)}\n`, "utf8");
    writePhaseRecord(fixture.repo, runKey, {
      schema: "phase/1",
      runKey,
      nonce: proof.nonce,
      phase: "executor-responded",
    });
    writeFileSync(
      join(runDir, "executor-result.json"),
      `${JSON.stringify(validResult(taskFor(fixture)))}\n`,
      "utf8",
    );
    const reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "2000"]);
    expect(reopened.code).toBe(0);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("reviewed");
    expect(field(reopened.stdout, "reused")).toBe("true");
    expect(stub.requests).toHaveLength(1);
    expect(readRawState(fixture.repo, runKey)).toBe(stateBefore);
    expect(existsSync(join(runDir, "phase.json"))).toBe(false);
    expect(existsSync(join(runDir, "turn-proof.json"))).toBe(false);
    expect(existsSync(join(runDir, "executor-result.json"))).toBe(false);
  } finally {
    stub.stop();
    fixture.cleanup();
  }
}, 15000);
