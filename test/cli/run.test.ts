import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
  base?: string;
  symlink?: { path: string; target: string };
}

interface Fixture {
  root: string;
  repo: string;
  card: string;
  base: string;
  cleanup: () => void;
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "patrol-p1-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  mustGit(repo, ["init", "-q"]);
  mustGit(repo, ["config", "user.name", "Patrol Test"]);
  mustGit(repo, ["config", "user.email", "patrol-test@example.invalid"]);
  writeFileSync(join(repo, "README.md"), "# Fixture\n", "utf8");
  if (options.symlink !== undefined) {
    const linkPath = join(repo, options.symlink.path);
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(options.symlink.target, linkPath);
  }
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
  const allow = options.allow ?? ["patrol-note.md"];
  const brief = options.brief ?? "Add a deterministic note.";
  const card = join(root, "card.md");
  writeFileSync(
    card,
    [
      "---",
      `base: ${options.base ?? base}`,
      "allow:",
      ...allow.map((entry) => `  - ${entry}`),
      "---",
      brief,
      "",
    ].join("\n"),
    "utf8",
  );
  return { root, repo, card, base, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
  args: string[];
}

function cli(args: string[]): CliResult {
  const argv = ["bun", cliPath, ...args];
  const result = spawnSync("bun", [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    args: argv,
  };
}

function field(output: string, name: string): string {
  const line = output.split("\n").find((entry) => entry.startsWith(`${name}: `));
  if (line === undefined) throw new Error(`missing field: ${name}`);
  return line.slice(name.length + 2).trim();
}

function expectFailure(result: CliResult, code: string): void {
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`error: ${code}:`);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain("patch:");
  expect(result.stderr).not.toContain("receipt:");
}

function cleanupOutput(stdout: string): void {
  const line = stdout.split("\n").find((entry) => entry.startsWith("receipt: "));
  if (line !== undefined) {
    rmSync(dirname(line.slice("receipt: ".length).trim()), { recursive: true, force: true });
  }
}

test("demo: the spawned CLI writes an applicable patch and a receipt and keeps the checkout intact", () => {
  const fixture = makeFixture();
  let stdout = "";
  try {
    const beforeStatus = mustGit(fixture.repo, ["status", "--porcelain"]);
    const beforeHead = mustGit(fixture.repo, ["rev-parse", "HEAD"]).trim();
    const beforeReadme = readFileSync(join(fixture.repo, "README.md"), "utf8");
    const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    stdout = result.stdout;
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("status: ok");
    expect(result.stdout).toContain(`base: ${fixture.base}`);
    expect(result.stdout).toContain("candidate: fake-1");
    expect(result.stdout).toContain("category: review");
    const patchPath = field(result.stdout, "patch");
    const receiptPath = field(result.stdout, "receipt");
    expect(existsSync(patchPath)).toBe(true);
    expect(existsSync(receiptPath)).toBe(true);
    const patch = readFileSync(patchPath, "utf8");
    expect(patch).toContain("diff --git a/patrol-note.md b/patrol-note.md");
    expect(patch).toContain("+Task ");
    const applyCheck = spawnSync("git", ["-C", fixture.repo, "apply", "--check", patchPath], {
      encoding: "utf8",
      env: gitEnv(),
    });
    expect(applyCheck.status).toBe(0);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
      schema: string;
      base: string;
      candidate: string;
      category: string;
      score: number;
      findings: number;
      patch: { file: string; sha256: string };
    };
    expect(receipt.schema).toBe("receipt/1");
    expect(receipt.base).toBe(fixture.base);
    expect(receipt.candidate).toBe("fake-1");
    expect(receipt.category).toBe("review");
    expect(receipt.score).toBe(4);
    expect(receipt.findings).toBe(1);
    expect(receipt.patch.file).toBe("change.patch");
    expect(receipt.patch.sha256).toBe(createHash("sha256").update(patch).digest("hex"));
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe(beforeStatus);
    expect(mustGit(fixture.repo, ["rev-parse", "HEAD"]).trim()).toBe(beforeHead);
    expect(readFileSync(join(fixture.repo, "README.md"), "utf8")).toBe(beforeReadme);
    expect(existsSync(join(fixture.repo, "patrol-note.md"))).toBe(false);
    const worktrees = mustGit(fixture.repo, ["worktree", "list", "--porcelain"])
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
    expect(worktrees.length).toBe(1);
  } finally {
    cleanupOutput(stdout);
    fixture.cleanup();
  }
});

test("a wrong base fails with a reason and leaves no patch or receipt", () => {
  const fixture = makeFixture({ base: "0".repeat(40) });
  try {
    const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expectFailure(result, "base");
    expect(result.stderr).toContain("does not match");
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    fixture.cleanup();
  }
});

const invalidCases: [string, Record<string, unknown>][] = [
  ["identity", { candidate: "fake-2" }],
  ["schema", { schema: "result/2" }],
  ["score", { score: 1, findings: [] }],
  ["category", { category: "deliver" }],
];

for (const [code, fake] of invalidCases) {
  test(`an invalid result (${code}) fails with a reason and leaves no patch or receipt`, () => {
    const fixture = makeFixture({ fake });
    try {
      const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
      expectFailure(result, code);
      expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
      expect(mustGit(fixture.repo, ["rev-parse", "HEAD"]).trim()).toBe(fixture.base);
    } finally {
      fixture.cleanup();
    }
  });
}

test("a path outside the card allowlist fails with a reason and leaves no patch or receipt", () => {
  const fixture = makeFixture({ fake: { path: "outside.txt" } });
  try {
    const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expectFailure(result, "path");
    expect(result.stderr).toContain("allowlist");
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    fixture.cleanup();
  }
});

test("a path traversal target is rejected with a reason and leaves no patch or receipt", () => {
  const fixture = makeFixture({ fake: { path: "../escape.txt" } });
  try {
    const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expectFailure(result, "path");
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    fixture.cleanup();
  }
});

test("a symlink target cannot redirect a write outside the workspace", () => {
  const fixture = makeFixture({
    symlink: { path: "patrol-note.md", target: "../../outside.txt" },
  });
  const outside = join(fixture.root, "outside.txt");
  writeFileSync(outside, "keep\n", "utf8");
  try {
    const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expectFailure(result, "path");
    expect(result.stderr).toContain("symlink");
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    fixture.cleanup();
  }
});

test("a synthetic secret stays out of argv, output, receipt and patch", () => {
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const fixture = makeFixture({
    brief: `Add a deterministic note.\nToken for this test: ${secret}`,
    fake: {
      findings: [
        {
          path: "patrol-note.md",
          line: 1,
          severity: "non-blocking",
          message: `observed ${secret}`,
        },
      ],
    },
  });
  let stdout = "";
  try {
    const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    stdout = result.stdout;
    expect(result.status).toBe(0);
    expect(result.args.some((arg) => arg.includes(secret))).toBe(false);
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);
    const patchPath = field(result.stdout, "patch");
    const receiptPath = field(result.stdout, "receipt");
    expect(readFileSync(receiptPath, "utf8")).not.toContain(secret);
    expect(readFileSync(patchPath, "utf8")).not.toContain(secret);
  } finally {
    cleanupOutput(stdout);
    fixture.cleanup();
  }
});

test("a secret in an invalid result is not echoed", () => {
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const fixture = makeFixture({ fake: { candidate: secret } });
  try {
    const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expectFailure(result, "identity");
    expect(result.stderr).not.toContain(secret);
    expect(result.stdout).not.toContain(secret);
  } finally {
    fixture.cleanup();
  }
});

test("missing arguments exit with usage", () => {
  const result = cli(["run"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("usage: patrol run --repo <dir> --card <file>");
});
