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
import { parseResult, ResultError, type TaskIdentity } from "../../packages/core/src/result.ts";
import { HarnessError } from "../../packages/harness/src/errors.ts";
import { EXTERNAL_CREDENTIAL_ENV } from "../../packages/harness/src/http-transport.ts";
import {
  loadCanonicalResultText,
  loadReviewPromptTemplate,
} from "../../packages/harness/src/prompt.ts";
import { runCard } from "../../packages/runner/src/run.ts";

const repoRoot = join(import.meta.dir, "../..");
const cliPath = join(repoRoot, "apps/cli/src/main.ts");
const BRIEF = "Add a deterministic note.";
const ALLOW = ["patrol-note.md"];
const BARRIER_ENV = "PATROL_TEST_BARRIER_DIR";

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  delete env[EXTERNAL_CREDENTIAL_ENV];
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "patrol-o51-")));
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

interface MutableResult {
  schema: string;
  task: TaskIdentity;
  candidate: string;
  category: string;
  score: number;
  findings: Array<Record<string, unknown>>;
}

function validResult(task: TaskIdentity): MutableResult {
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
        message: "The note is accurate and stays within the allowed path.",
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

function runCli(args: string[], env: NodeJS.ProcessEnv): CliResult {
  const result = spawnSync("bun", [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env,
    timeout: 20000,
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function runExternal(
  fixture: Fixture,
  url: string,
  env: NodeJS.ProcessEnv,
  extra: string[] = [],
): Promise<CliResult> {
  const running = startCli(externalArgs(fixture, url, extra), env);
  return await running.done;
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
    child.once("close", (code) => resolve({ code, stdout, stderr }));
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

async function waitFor(predicate: () => boolean, label: string, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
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

function readProof(repo: string, runKey: string): ProofView | null {
  const file = join(runDirOf(repo, runKey), "turn-proof.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as ProofView;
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

function collectFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(path));
    else files.push(path);
  }
  return files;
}

function expectNoSecretInTree(directory: string, secret: string): void {
  for (const file of collectFiles(directory)) {
    expect(readFileSync(file, "utf8")).not.toContain(secret);
  }
}

function makeBarrier(): string {
  return mkdtempSync(join(tmpdir(), "patrol-o51-barrier-"));
}

function releaseBarrier(barrier: string, ...names: string[]): void {
  for (const name of names) {
    writeFileSync(join(barrier, `${name}.release`), "go\n");
  }
}

function expectNoExternalArtifacts(fixture: Fixture, runKey: string): void {
  const runDir = runDirOf(fixture.repo, runKey);
  expect(existsSync(join(runDir, "effect"))).toBe(false);
  expect(existsSync(join(runDir, "result.json"))).toBe(false);
  expect(existsSync(join(runDir, "turn.json"))).toBe(false);
  expect(existsSync(join(runDir, "phase.json"))).toBe(false);
  expect(existsSync(join(runDir, "turn-proof.json"))).toBe(false);
  expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
  expect(branchExists(fixture.repo, runKey)).toBe(false);
  expect(worktreeCount(fixture.repo)).toBe(1);
  expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
}

test("demo: loopback HTTP external executor produces reviewed result, no fake artifacts, and reopen makes zero HTTP", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const task = taskFor(fixture);
  const args = externalArgs(fixture, stub.url, ["--timeout-ms", "2000"]);
  try {
    expect(args.join(" ")).not.toContain(secret);
    const result = await runExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "2000"],
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(field(result.stdout, "status")).toBe("reviewed");
    expect(field(result.stdout, "reused")).toBe("false");
    expect(field(result.stdout, "candidate")).toBe(task.candidate);
    expect(field(result.stdout, "category")).toBe("review");
    expect(field(result.stdout, "score")).toBe("4");
    expect(field(result.stdout, "findings")).toBe("1");
    const returned = JSON.parse(field(result.stdout, "result")) as unknown;
    expect(parseResult(task, returned).findings[0]?.path).toBe("patrol-note.md");
    expect(result.stdout).not.toContain("patch:");
    expect(result.stdout).not.toContain("receipt:");
    expect(result.stdout).not.toContain("branch:");
    expect(result.stdout).not.toContain("evidence:");
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);

    expect(stub.requests).toHaveLength(1);
    const request = stub.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe(stub.url);
    expect(request?.authorization).toBe(`Bearer ${secret}`);
    expect(request?.bodyText).not.toContain(secret);
    const body = request?.body as {
      prompt: string;
      task: TaskIdentity;
      workspace: string;
    };
    expect(body.task).toEqual(task);
    expect(body.prompt).toContain(task.id);
    expect(body.prompt).toContain(task.base);
    expect(body.prompt).toContain(task.candidate);
    expect(body.prompt).toContain(BRIEF);
    expect(body.prompt).toContain(`- ${ALLOW[0]}`);
    expect(body.prompt).toContain("Instruction precedence");
    expect(body.prompt).toContain(loadCanonicalResultText().trim());
    expect(body.prompt).not.toMatch(/\{\{[^{}]*\}\}/);
    expect(body.prompt).not.toContain(secret);
    expect(body.workspace).not.toContain(secret);

    const runKey = singleRunKey(fixture.repo);
    const state = readState(fixture.repo, runKey);
    expect(state.schema).toBe("run/1");
    expect(state.status).toBe("reviewed");
    expect(state.cause).toBeNull();
    expect(state.controllerPid).toBeNull();
    expect(state.childPid).toBeNull();
    expect(state.workspace).toBeNull();
    expect(state.workRoot).toBeNull();
    expect(state.effect).toBeNull();
    expect(state.result).toEqual(parseResult(task, returned));
    expectNoExternalArtifacts(fixture, runKey);
    expectNoSecretInTree(join(gitDirOf(fixture.repo), "patrol"), secret);
    const rawBefore = readRawState(fixture.repo, runKey);

    const reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "2000"]);
    expect(reopened.code).toBe(0);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("reviewed");
    expect(field(reopened.stdout, "reused")).toBe("true");
    expect(JSON.parse(field(reopened.stdout, "result"))).toEqual(state.result);
    expect(stub.requests).toHaveLength(1);
    expect(readRawState(fixture.repo, runKey)).toBe(rawBefore);
    expectNoExternalArtifacts(fixture, runKey);
  } finally {
    stub.stop();
    fixture.cleanup();
  }
});

test("invalid external responses are rejected without retry and leave no fake artifacts", async () => {
  const cases: Array<{ name: string; code: string; mutate: (value: MutableResult) => void }> = [
    {
      name: "category",
      code: "category",
      mutate: (value) => {
        value.category = "deliver";
      },
    },
    {
      name: "missing path",
      code: "schema",
      mutate: (value) => {
        delete value.findings[0]?.path;
      },
    },
    {
      name: "blocking without line",
      code: "schema",
      mutate: (value) => {
        value.findings = [
          { path: "patrol-note.md", line: null, severity: "blocking", message: "Needs a line." },
        ];
      },
    },
    {
      name: "placeholder",
      code: "placeholder",
      mutate: (value) => {
        if (value.findings[0] !== undefined) value.findings[0].message = "{{FINDINGS}}";
      },
    },
  ];
  for (const item of cases) {
    const fixture = makeFixture();
    const secret = `ghp_${randomBytes(18).toString("hex")}`;
    const stub = startStub((request) => {
      const body = request.body as { task?: TaskIdentity } | null;
      if (body?.task === undefined) return jsonResponse({ error: "missing task" }, 400);
      const value = validResult(body.task);
      item.mutate(value);
      return jsonResponse(value);
    });
    try {
      const result = await runExternal(
        fixture,
        stub.url,
        testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
        ["--timeout-ms", "2000"],
      );
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`error: ${item.code}:`);
      expect(result.stderr).not.toContain(secret);
      expect(stub.requests).toHaveLength(1);
      const runKey = singleRunKey(fixture.repo);
      const state = readState(fixture.repo, runKey);
      expect(state.status).toBe("failed");
      expect(state.cause?.startsWith(`${item.code}:`)).toBe(true);
      expect(state.result).toBeNull();
      expect(state.effect).toBeNull();
      expectNoExternalArtifacts(fixture, runKey);
      expectNoSecretInTree(join(gitDirOf(fixture.repo), "patrol"), secret);

      const reopened = await runExternal(
        fixture,
        stub.url,
        testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
        ["--timeout-ms", "2000"],
      );
      expect(reopened.code).toBe(1);
      expect(reopened.stdout).toBe("");
      expect(reopened.stderr).toContain("error: failed:");
      expect(stub.requests).toHaveLength(1);
    } finally {
      stub.stop();
      fixture.cleanup();
    }
  }
});

test("timeout aborts the external call with a fixed error and no retry", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return validStubHandler(request);
  });
  try {
    const result = await runExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "80"],
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: executor:");
    expect(result.stderr).toContain("timed out");
    expect(result.stderr).not.toContain(secret);
    expect(result.stderr).not.toContain(stub.url);
    expect(stub.requests).toHaveLength(1);
    const runKey = singleRunKey(fixture.repo);
    expect(readState(fixture.repo, runKey).status).toBe("failed");
    expect(readState(fixture.repo, runKey).cause).toContain("timed out");
    expectNoExternalArtifacts(fixture, runKey);

    const reopened = await runExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
      ["--timeout-ms", "80"],
    );
    expect(reopened.code).toBe(1);
    expect(reopened.stderr).toContain("error: failed:");
    expect(stub.requests).toHaveLength(1);
  } finally {
    stub.stop();
    fixture.cleanup();
  }
});

test("HTTP errors and credential echoes are rejected without leaking the body, URL or key", async () => {
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const cases: Array<{
    name: string;
    handler: (request: RecordedRequest) => Response;
    message: string;
  }> = [
    {
      name: "5xx",
      message: "returned an error",
      handler: (request) => {
        void request;
        return new Response(`upstream-sensitive-body ${secret}`, { status: 500 });
      },
    },
    {
      name: "echoed credential",
      message: "response rejected",
      handler: (request) => {
        const body = request.body as { task?: TaskIdentity } | null;
        const value = validResult(body?.task ?? { id: "x", base: "a".repeat(40), candidate: "x" });
        if (value.findings[0] !== undefined) value.findings[0].message = `echo ${secret}`;
        return jsonResponse(value);
      },
    },
  ];
  for (const item of cases) {
    const fixture = makeFixture();
    const stub = startStub(item.handler);
    try {
      const result = await runExternal(
        fixture,
        stub.url,
        testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
        ["--timeout-ms", "2000"],
      );
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("error: executor:");
      expect(result.stderr).toContain(item.message);
      expect(result.stderr).not.toContain(secret);
      expect(result.stderr).not.toContain("upstream-sensitive-body");
      expect(result.stderr).not.toContain(stub.url);
      expect(stub.requests).toHaveLength(1);
      const runKey = singleRunKey(fixture.repo);
      const raw = readRawState(fixture.repo, runKey);
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain(stub.url);
      expect(raw).not.toContain("upstream-sensitive-body");
      expect(readState(fixture.repo, runKey).status).toBe("failed");
      expectNoExternalArtifacts(fixture, runKey);
    } finally {
      stub.stop();
      fixture.cleanup();
    }
  }
});

test("only loopback URLs are accepted and credential cannot be carried in URL or body", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  try {
    const urls = [
      `http://localhost:${stub.port}/v1/review`,
      `http://user:${secret}@127.0.0.1:${stub.port}/v1/review`,
      `http://127.0.0.1:${stub.port}/v1/review?key=${secret}`,
      "http://192.0.2.1:9/v1/review",
    ];
    for (const url of urls) {
      const result = await runExternal(
        fixture,
        url,
        testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret }),
        ["--timeout-ms", "2000"],
      );
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("error: url:");
      expect(result.stderr).not.toContain(secret);
      expect(result.stderr).not.toContain(url);
      expect(stub.requests).toHaveLength(0);
      expect(existsSync(runsRootOf(fixture.repo))).toBe(false);
    }

    const missingCredential = await runExternal(fixture, stub.url, testEnv(), [
      "--timeout-ms",
      "2000",
    ]);
    expect(missingCredential.code).toBe(1);
    expect(missingCredential.stdout).toBe("");
    expect(missingCredential.stderr).toContain("error: executor:");
    expect(missingCredential.stderr).toContain("credential");
    expect(stub.requests).toHaveLength(0);
    expect(existsSync(runsRootOf(fixture.repo))).toBe(false);
  } finally {
    stub.stop();
    fixture.cleanup();
  }
});

test("runtime preflight rejects an invalid canonical example or prompt before any HTTP call", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const example = JSON.parse(loadCanonicalResultText()) as MutableResult;
  example.category = "deliver";
  try {
    let error: unknown = null;
    try {
      await runCard({
        repo: fixture.repo,
        card: fixture.card,
        executor: "external",
        external: {
          url: stub.url,
          credential: secret,
          timeoutMs: 2000,
          exampleText: JSON.stringify(example),
        },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ResultError);
    expect((error as ResultError).code).toBe("category");
    expect(stub.requests).toHaveLength(0);
    expect(existsSync(runsRootOf(fixture.repo))).toBe(false);

    const template = `${loadReviewPromptTemplate()}\n{{EXTRA_SLOT}}\n`;
    error = null;
    try {
      await runCard({
        repo: fixture.repo,
        card: fixture.card,
        executor: "external",
        external: {
          url: stub.url,
          credential: secret,
          timeoutMs: 2000,
          promptTemplate: template,
        },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HarnessError);
    expect((error as HarnessError).code).toBe("placeholder");
    expect(stub.requests).toHaveLength(0);
    expect(existsSync(runsRootOf(fixture.repo))).toBe(false);
  } finally {
    stub.stop();
    fixture.cleanup();
  }
});

test("kill at executor-invoke preserves state, turn directory and owner and reopens as state error without HTTP", async () => {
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
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret, [BARRIER_ENV]: barrier }),
      ["--timeout-ms", "5000"],
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "after-executor-invoke.ready")),
      "after-executor-invoke barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const runDir = runDirOf(fixture.repo, runKey);
    expect(stub.requests).toHaveLength(0);
    const before = readRawState(fixture.repo, runKey);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("running");
    expect(state.childPid).toBeNull();
    expect(state.workspace).toBeNull();
    expect(state.workRoot).toBe(turnDirOf(fixture.repo, runKey));
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-invoke");
    expect(readProof(fixture.repo, runKey)?.runKey).toBe(runKey);
    expect(existsSync(join(turnDirOf(fixture.repo, runKey), "owner.json"))).toBe(true);
    expect(existsSync(join(runDir, "effect"))).toBe(false);

    killHard(controller);
    await running.done;
    controller = undefined;

    const reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(1);
    expect(reopened.stdout).toBe("");
    expect(reopened.stderr).toContain("error: state:");
    expect(reopened.stderr).toContain("executor-invoke");
    expect(reopened.stderr).not.toContain(secret);
    expect(stub.requests).toHaveLength(0);
    expect(readRawState(fixture.repo, runKey)).toBe(before);
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-invoke");
    expect(readProof(fixture.repo, runKey)?.runKey).toBe(runKey);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(existsSync(join(turnDirOf(fixture.repo, runKey), "owner.json"))).toBe(true);
    expect(branchExists(fixture.repo, runKey)).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);

    // The executor-invoke arm runs before ownership resolution: damaged owner evidence is not touched either.
    rmSync(join(turnDirOf(fixture.repo, runKey), "owner.json"));
    const tampered = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(tampered.code).toBe(1);
    expect(tampered.stdout).toBe("");
    expect(tampered.stderr).toContain("error: state:");
    expect(tampered.stderr).toContain("executor-invoke");
    expect(tampered.stderr).not.toContain("owner");
    expect(stub.requests).toHaveLength(0);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(true);
    expect(readRawState(fixture.repo, runKey)).toBe(before);
  } finally {
    killHard(controller);
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
});

test("kill after executor-responded before the terminal write completes reviewed on reopen with zero extra HTTP", async () => {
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
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret, [BARRIER_ENV]: barrier }),
      ["--timeout-ms", "5000"],
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "after-executor-response.ready")),
      "after-executor-response barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const runDir = runDirOf(fixture.repo, runKey);
    expect(stub.requests).toHaveLength(1);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("running");
    expect(state.childPid).toBeNull();
    expect(state.result).toBeNull();
    expect(readPhase(fixture.repo, runKey)?.phase).toBe("executor-responded");
    expect(existsSync(join(runDir, "executor-result.json"))).toBe(true);
    expect(existsSync(join(runDir, "effect"))).toBe(false);
    expect(existsSync(join(turnDirOf(fixture.repo, runKey), "owner.json"))).toBe(true);

    killHard(controller);
    await running.done;
    controller = undefined;

    const reopened = await runExternal(fixture, stub.url, testEnv(), ["--timeout-ms", "5000"]);
    expect(reopened.code).toBe(0);
    expect(reopened.stderr).toBe("");
    expect(field(reopened.stdout, "status")).toBe("reviewed");
    expect(field(reopened.stdout, "reused")).toBe("true");
    expect(
      parseResult(taskFor(fixture), JSON.parse(field(reopened.stdout, "result"))).category,
    ).toBe("review");
    expect(stub.requests).toHaveLength(1);
    const recovered = readState(fixture.repo, runKey);
    expect(recovered.status).toBe("reviewed");
    expect(recovered.effect).toBeNull();
    expect(recovered.result).not.toBeNull();
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    expect(readProof(fixture.repo, runKey)).toBeNull();
    expect(existsSync(join(runDir, "executor-result.json"))).toBe(false);
    expect(existsSync(turnDirOf(fixture.repo, runKey))).toBe(false);
    expect(branchExists(fixture.repo, runKey)).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    killHard(controller);
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
});

test("a failure to publish executor-invoke does not call the HTTP stub", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const barrier = makeBarrier();
  let controller: ChildProcess | undefined;
  try {
    releaseBarrier(barrier, "before-work-root");
    const running = startExternal(
      fixture,
      stub.url,
      testEnv({ [EXTERNAL_CREDENTIAL_ENV]: secret, [BARRIER_ENV]: barrier }),
      ["--timeout-ms", "5000"],
    );
    controller = running.child;
    await waitFor(
      () => existsSync(join(barrier, "before-executor-invoke.ready")),
      "before-executor-invoke barrier",
    );
    const runKey = singleRunKey(fixture.repo);
    const runDir = runDirOf(fixture.repo, runKey);
    expect(existsSync(join(runDir, "phase.json"))).toBe(false);
    expect(readState(fixture.repo, runKey).status).toBe("running");
    mkdirSync(join(runDir, "phase.json"));
    writeFileSync(join(runDir, "phase.json", "blocked"), "", "utf8");
    writeFileSync(join(barrier, "before-executor-invoke.release"), "go\n");
    const result = await running.done;
    controller = undefined;
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: state:");
    expect(result.stderr).toContain("phase could not be published");
    expect(stub.requests).toHaveLength(0);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("failed");
    expect(state.cause).toContain("phase could not be published");
    expect(state.result).toBeNull();
    expect(existsSync(join(runDir, "effect"))).toBe(false);
    expect(branchExists(fixture.repo, runKey)).toBe(false);
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    killHard(controller);
    rmSync(barrier, { recursive: true, force: true });
    stub.stop();
    fixture.cleanup();
  }
});

test("the credential is absent from the git environment", async () => {
  const fixture = makeFixture();
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const stub = startStub(validStubHandler);
  const shim = join(fixture.root, "shim");
  const log = join(fixture.root, "git-env.log");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(shim);
  writeFileSync(join(shim, "git"), `#!/bin/sh\nenv >> "${log}"\nexec "${realGit}" "$@"\n`, "utf8");
  spawnSync("chmod", ["755", join(shim, "git")]);
  try {
    const result = await runExternal(
      fixture,
      stub.url,
      testEnv({
        [EXTERNAL_CREDENTIAL_ENV]: secret,
        PATH: `${shim}:${process.env.PATH ?? ""}`,
      }),
      ["--timeout-ms", "2000"],
    );
    expect(result.code).toBe(0);
    expect(field(result.stdout, "status")).toBe("reviewed");
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, "utf8")).not.toContain(secret);
  } finally {
    stub.stop();
    fixture.cleanup();
  }
});

test("patrol run without the external flag still uses the fake executor by default", () => {
  const fixture = makeFixture();
  try {
    const result = runCli(["run", "--repo", fixture.repo, "--card", fixture.card], testEnv());
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(field(result.stdout, "status")).toBe("ok");
    const runKey = singleRunKey(fixture.repo);
    const state = readState(fixture.repo, runKey);
    expect(state.status).toBe("completed");
    expect(state.effect).not.toBeNull();
    expect(state.result).toBeNull();
    expect(existsSync(join(turnDirOf(fixture.repo, runKey)))).toBe(false);
    expect(readPhase(fixture.repo, runKey)).toBeNull();
    expect(worktreeCount(fixture.repo)).toBe(1);
  } finally {
    fixture.cleanup();
  }
});
