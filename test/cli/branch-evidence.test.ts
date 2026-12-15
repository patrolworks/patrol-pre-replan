import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  base: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "patrol-branch-"));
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
      "  - patrol-note.md",
      "---",
      "Add a deterministic note.",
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
}

function cli(args: string[]): CliResult {
  const result = spawnSync("bun", [cliPath, ...args], { cwd: repoRoot, encoding: "utf8" });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function field(output: string, name: string): string {
  const line = output.split("\n").find((entry) => entry.startsWith(`${name}: `));
  if (line === undefined) throw new Error(`missing field: ${name}`);
  return line.slice(name.length + 2).trim();
}

function branchCount(repo: string): number {
  return mustGit(repo, ["for-each-ref", "--format=%(refname)", "refs/heads"])
    .split("\n")
    .filter((line) => line !== "").length;
}

test("demo: a completed run leaves a local branch and evidence whose head is that commit", () => {
  const fixture = makeFixture();
  try {
    const beforeHead = mustGit(fixture.repo, ["rev-parse", "HEAD"]).trim();
    const beforeStatus = mustGit(fixture.repo, ["status", "--porcelain"]);
    const beforeBranches = branchCount(fixture.repo);
    const result = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const branch = field(result.stdout, "branch");
    const commit = field(result.stdout, "commit");
    const evidencePath = field(result.stdout, "evidence");
    expect(branch).toBe(`patrol/${field(result.stdout, "run")}`);
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(evidencePath)).toBe(true);
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      schema: string;
      run: string;
      base: string;
      branch: string;
      commit: string;
      patch: { file: string; sha256: string };
    };
    expect(evidence.schema).toBe("evidence/1");
    expect(evidence.run).toBe(field(result.stdout, "run"));
    expect(evidence.base).toBe(fixture.base);
    expect(evidence.branch).toBe(branch);
    expect(evidence.commit).toBe(commit);
    expect(evidence.patch.file).toBe("change.patch");
    expect(mustGit(fixture.repo, ["rev-parse", branch]).trim()).toBe(commit);
    expect(mustGit(fixture.repo, ["rev-parse", `${commit}^`]).trim()).toBe(fixture.base);
    expect(mustGit(fixture.repo, ["show", `${commit}:patrol-note.md`])).toContain("Task ");
    expect(mustGit(fixture.repo, ["rev-parse", "HEAD"]).trim()).toBe(beforeHead);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe(beforeStatus);
    expect(existsSync(join(fixture.repo, "patrol-note.md"))).toBe(false);
    expect(branchCount(fixture.repo)).toBe(beforeBranches + 1);
    expect(
      mustGit(fixture.repo, ["worktree", "list", "--porcelain"])
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length,
    ).toBe(1);
  } finally {
    fixture.cleanup();
  }
});

test("a second invocation reuses the same branch and commit and creates no other branch", () => {
  const fixture = makeFixture();
  try {
    const first = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(first.status).toBe(0);
    const branch = field(first.stdout, "branch");
    const commit = field(first.stdout, "commit");
    const evidencePath = field(first.stdout, "evidence");
    const branchesAfterFirst = branchCount(fixture.repo);

    const second = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(second.status).toBe(0);
    expect(second.stderr).toBe("");
    expect(field(second.stdout, "reused")).toBe("true");
    expect(field(second.stdout, "branch")).toBe(branch);
    expect(field(second.stdout, "commit")).toBe(commit);
    expect(field(second.stdout, "evidence")).toBe(evidencePath);
    expect(field(second.stdout, "patch")).toBe(field(first.stdout, "patch"));
    expect(mustGit(fixture.repo, ["rev-parse", branch]).trim()).toBe(commit);
    expect(mustGit(fixture.repo, ["rev-parse", "HEAD"]).trim()).toBe(fixture.base);
    expect(branchCount(fixture.repo)).toBe(branchesAfterFirst);
  } finally {
    fixture.cleanup();
  }
});

test("a deleted branch comes back at the same commit instead of a new one", () => {
  const fixture = makeFixture();
  try {
    const first = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(first.status).toBe(0);
    const branch = field(first.stdout, "branch");
    const commit = field(first.stdout, "commit");
    mustGit(fixture.repo, ["update-ref", "-d", `refs/heads/${branch}`]);
    expect(git(fixture.repo, ["rev-parse", "--verify", branch]).status).not.toBe(0);

    const second = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(second.status).toBe(0);
    expect(field(second.stdout, "reused")).toBe("true");
    expect(field(second.stdout, "commit")).toBe(commit);
    expect(mustGit(fixture.repo, ["rev-parse", branch]).trim()).toBe(commit);
    expect(mustGit(fixture.repo, ["rev-parse", "HEAD"]).trim()).toBe(fixture.base);
  } finally {
    fixture.cleanup();
  }
});

test("a local branch already pointing at another commit is never moved", () => {
  const fixture = makeFixture();
  try {
    const first = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(first.status).toBe(0);
    const branch = field(first.stdout, "branch");
    mustGit(fixture.repo, ["update-ref", `refs/heads/${branch}`, fixture.base]);

    const second = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(second.status).toBe(1);
    expect(second.stdout).toBe("");
    expect(second.stderr).toContain("error: branch:");
    expect(mustGit(fixture.repo, ["rev-parse", branch]).trim()).toBe(fixture.base);
  } finally {
    fixture.cleanup();
  }
});
