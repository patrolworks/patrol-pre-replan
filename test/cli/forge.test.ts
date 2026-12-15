import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
const ALLOW = ["patrol-note.md"];
const BRIEF = "Add a deterministic note.";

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

function bareGit(bare: string, args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync("git", ["--git-dir", bare, ...args], {
    encoding: "utf8",
    env: gitEnv(),
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

function bareRefs(bare: string): string[] {
  const result = bareGit(bare, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  if (result.status !== 0) throw new Error("cannot list destination refs");
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .sort();
}

interface Fixture {
  root: string;
  repo: string;
  card: string;
  bare: string;
  base: string;
  cleanup: () => void;
}

function makeFixture(options: { allow?: string[]; fake?: unknown } = {}): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "patrol-forge-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  mustGit(repo, ["init", "-q"]);
  mustGit(repo, ["config", "user.name", "Patrol Test"]);
  mustGit(repo, ["config", "user.email", "patrol-test@example.invalid"]);
  writeFileSync(join(repo, "README.md"), "# Fixture\n", "utf8");
  if (options.fake !== undefined) {
    mkdirSync(join(repo, ".patrol"));
    writeFileSync(join(repo, ".patrol", "fake.json"), `${JSON.stringify(options.fake)}\n`, "utf8");
  }
  mustGit(repo, ["add", "-A"]);
  mustGit(repo, ["commit", "-q", "-m", "fixture root"]);
  writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n", "utf8");
  mustGit(repo, ["add", "-A"]);
  mustGit(repo, ["commit", "-q", "-m", "fixture base"]);
  const base = mustGit(repo, ["rev-parse", "HEAD"]).trim();
  const card = join(root, "card.md");
  const allow = options.allow ?? ALLOW;
  writeFileSync(
    card,
    [
      "---",
      `base: ${base}`,
      "allow:",
      ...allow.map((entry) => `  - ${entry}`),
      "---",
      BRIEF,
      "",
    ].join("\n"),
    "utf8",
  );
  const bare = join(root, "bare.git");
  const initBare = spawnSync("git", ["init", "-q", "--bare", bare], {
    encoding: "utf8",
    env: gitEnv(),
  });
  if (initBare.status !== 0) throw new Error("cannot create the destination");
  return {
    root,
    repo,
    card,
    bare,
    base,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[]): CliResult {
  const result = spawnSync("bun", [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, PATROL_TEST_BARRIER_DIR: "" },
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function field(output: string, name: string): string {
  const line = output.split("\n").find((entry) => entry.startsWith(`${name}: `));
  if (line === undefined) throw new Error(`missing field: ${name}`);
  return line.slice(name.length + 2).trim();
}

function runKeyOf(output: string): string {
  return field(output, "run");
}

function runDirOf(fixture: Fixture, runKey: string): string {
  const gitDir = realpathSync(mustGit(fixture.repo, ["rev-parse", "--absolute-git-dir"]).trim());
  return join(gitDir, "patrol", "runs", runKey);
}

function completeRun(fixture: Fixture): { runKey: string; commit: string; runDir: string } {
  const run = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
  if (run.code !== 0) throw new Error(`run failed: ${run.stderr}`);
  const runKey = runKeyOf(run.stdout);
  return { runKey, commit: field(run.stdout, "commit"), runDir: runDirOf(fixture, runKey) };
}

function forge(fixture: Fixture, runKey: string): CliResult {
  return cli(["forge", "--repo", fixture.repo, "--run", runKey, "--bare", fixture.bare]);
}

function expectRefusal(result: CliResult, code: string, fixture: Fixture): void {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(`error: ${code}:`);
  expect(bareRefs(fixture.bare)).toEqual([]);
}

test("demo: a completed run is published to a local bare repository and repeated publication is idempotent", () => {
  const fixture = makeFixture();
  try {
    const { runKey, commit } = completeRun(fixture);
    const first = forge(fixture, runKey);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(field(first.stdout, "status")).toBe("ok");
    expect(field(first.stdout, "reused")).toBe("false");
    expect(field(first.stdout, "run")).toBe(runKey);
    expect(field(first.stdout, "branch")).toBe(`patrol/${runKey}`);
    expect(field(first.stdout, "commit")).toBe(commit);
    expect(field(first.stdout, "bare")).toBe(fixture.bare);
    const branch = `refs/heads/patrol/${runKey}`;
    expect(bareRefs(fixture.bare)).toEqual([`${branch} ${commit}`]);
    const content = bareGit(fixture.bare, ["show", `${branch}:patrol-note.md`]);
    expect(content.status).toBe(0);
    expect(content.stdout).toContain("Task ");

    const second = forge(fixture, runKey);
    expect(second.code).toBe(0);
    expect(field(second.stdout, "reused")).toBe("true");
    expect(field(second.stdout, "commit")).toBe(commit);
    expect(bareRefs(fixture.bare)).toEqual([`${branch} ${commit}`]);
    expect(mustGit(fixture.repo, ["rev-parse", "HEAD"]).trim()).toBe(fixture.base);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
  } finally {
    fixture.cleanup();
  }
});

test("a run that is not completed is refused and the destination stays untouched", () => {
  const fixture = makeFixture({ allow: ["other-file.md"] });
  try {
    const failed = cli(["run", "--repo", fixture.repo, "--card", fixture.card]);
    expect(failed.code).toBe(1);
    const runKey = readdirSync(
      join(
        realpathSync(mustGit(fixture.repo, ["rev-parse", "--absolute-git-dir"]).trim()),
        "patrol",
        "runs",
      ),
    )[0] as string;
    const result = forge(fixture, runKey);
    expectRefusal(result, "run", fixture);
    expect(result.stderr).toContain("not completed");
  } finally {
    fixture.cleanup();
  }
});

test("missing or invalid evidence is refused and the destination stays untouched", () => {
  const fixture = makeFixture();
  try {
    const { runKey, runDir } = completeRun(fixture);
    const evidence = join(runDir, "effect", "evidence.json");
    const original = readFileSync(evidence, "utf8");

    rmSync(evidence);
    expectRefusal(forge(fixture, runKey), "evidence", fixture);

    writeFileSync(evidence, "{ not json\n", "utf8");
    expectRefusal(forge(fixture, runKey), "evidence", fixture);

    writeFileSync(
      evidence,
      `${JSON.stringify({ ...JSON.parse(original), run: "0".repeat(24) })}\n`,
    );
    expectRefusal(forge(fixture, runKey), "evidence", fixture);

    writeFileSync(evidence, original, "utf8");
    expect(forge(fixture, runKey).code).toBe(0);
  } finally {
    fixture.cleanup();
  }
});

test("a patch that diverges from the receipt is refused and the destination stays untouched", () => {
  const fixture = makeFixture();
  try {
    const { runKey, runDir } = completeRun(fixture);
    const patch = join(runDir, "effect", "change.patch");
    writeFileSync(patch, `${readFileSync(patch, "utf8")}\n`, "utf8");
    const result = forge(fixture, runKey);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: receipt:");
    expect(bareRefs(fixture.bare)).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("evidence pointing at another commit is refused and the destination stays untouched", () => {
  const fixture = makeFixture();
  try {
    const { runKey, runDir } = completeRun(fixture);
    const evidenceFile = join(runDir, "effect", "evidence.json");
    const evidence = JSON.parse(readFileSync(evidenceFile, "utf8")) as Record<string, unknown>;
    writeFileSync(
      evidenceFile,
      `${JSON.stringify({ ...evidence, commit: fixture.base }, null, 2)}\n`,
      "utf8",
    );
    const result = forge(fixture, runKey);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: commit:");
    expect(bareRefs(fixture.bare)).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("a commit whose parent is the base but whose tree diverges is refused", () => {
  const fixture = makeFixture();
  const indexPath = join(fixture.root, "divergent-index");
  try {
    const { runKey, runDir } = completeRun(fixture);
    const env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_INDEX_FILE: indexPath };
    const blob = spawnSync("git", ["-C", fixture.repo, "hash-object", "-w", "--stdin"], {
      input: "# unrelated content\n",
      encoding: "utf8",
      env: gitEnv(),
    });
    expect(blob.status).toBe(0);
    const blobSha = (blob.stdout ?? "").trim();
    const steps = [
      ["read-tree", fixture.base],
      ["update-index", "--add", "--cacheinfo", "100644", blobSha, "unrelated.md"],
      ["write-tree"],
    ];
    let tree = "";
    for (const step of steps) {
      const result = spawnSync("git", ["-C", fixture.repo, ...step], {
        encoding: "utf8",
        env,
      });
      expect(result.status).toBe(0);
      if (step[0] === "write-tree") tree = (result.stdout ?? "").trim();
    }
    expect(tree).not.toBe("");
    const divergent = spawnSync(
      "git",
      ["-C", fixture.repo, "commit-tree", tree, "-p", fixture.base, "-m", "divergent child"],
      { encoding: "utf8", env: gitEnv() },
    );
    expect(divergent.status).toBe(0);
    const commit = (divergent.stdout ?? "").trim();
    expect(mustGit(fixture.repo, ["rev-parse", `${commit}^`]).trim()).toBe(fixture.base);
    expect(mustGit(fixture.repo, ["rev-parse", `${commit}^{tree}`]).trim()).toBe(tree);

    const evidenceFile = join(runDir, "effect", "evidence.json");
    const evidence = JSON.parse(readFileSync(evidenceFile, "utf8")) as Record<string, unknown>;
    writeFileSync(evidenceFile, `${JSON.stringify({ ...evidence, commit }, null, 2)}\n`, "utf8");
    const result = forge(fixture, runKey);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: commit:");
    expect(result.stderr).toContain("tree diverges");
    expect(bareRefs(fixture.bare)).toEqual([]);
  } finally {
    rmSync(indexPath, { force: true });
    fixture.cleanup();
  }
});

test("a missing commit is refused with its own message and no machine path", () => {
  const fixture = makeFixture();
  try {
    const { runKey, runDir } = completeRun(fixture);
    const evidenceFile = join(runDir, "effect", "evidence.json");
    const evidence = JSON.parse(readFileSync(evidenceFile, "utf8")) as Record<string, unknown>;
    writeFileSync(
      evidenceFile,
      `${JSON.stringify({ ...evidence, commit: "a".repeat(40) }, null, 2)}\n`,
      "utf8",
    );
    const result = forge(fixture, runKey);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "error: commit: run evidence commit is missing from this repository",
    );
    expect(result.stderr).not.toContain(fixture.repo);
    expect(result.stderr).not.toContain("git -C");
    expect(bareRefs(fixture.bare)).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("a lost create-only race that ends at the same commit reports reuse", () => {
  const fixture = makeFixture();
  const shim = join(fixture.root, "shim");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(shim);
  // The first update-ref of the run branch applies for real and then fails, as a racing process would.
  writeFileSync(
    join(shim, "git"),
    [
      "#!/bin/sh",
      'prev=""',
      "update=0",
      'for a in "$@"; do',
      '  if [ "$prev" = "update-ref" ] && [ "${a#refs/heads/patrol/}" != "$a" ]; then update=1; fi',
      '  prev="$a"',
      "done",
      `if [ "$update" = "1" ]; then ${realGit} "$@"; exit 1; fi`,
      `exec ${realGit} "$@"`,
      "",
    ].join("\n"),
  );
  spawnSync("chmod", ["755", join(shim, "git")]);
  try {
    const { runKey, commit } = completeRun(fixture);
    const env = { ...process.env, PATH: `${shim}:${process.env.PATH ?? ""}` };
    const result = spawnSync(
      "bun",
      [cliPath, "forge", "--repo", fixture.repo, "--run", runKey, "--bare", fixture.bare],
      { cwd: repoRoot, encoding: "utf8", env },
    );
    expect(result.status).toBe(0);
    expect((result.stdout ?? "").includes("reused: true")).toBe(true);
    expect(bareRefs(fixture.bare)).toEqual([`refs/heads/patrol/${runKey} ${commit}`]);
  } finally {
    fixture.cleanup();
  }
});

test("a create-only failure that leaves no branch is an error, and the next run publishes", () => {
  const fixture = makeFixture();
  const shim = join(fixture.root, "shim-fail");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(shim);
  // The ref creation fails and creates nothing, which is neither a race won by another process nor a reuse.
  writeFileSync(
    join(shim, "git"),
    [
      "#!/bin/sh",
      'prev=""',
      "update=0",
      'for a in "$@"; do',
      '  if [ "$prev" = "update-ref" ] && [ "${a#refs/heads/patrol/}" != "$a" ]; then update=1; fi',
      '  prev="$a"',
      "done",
      'if [ "$update" = "1" ]; then exit 1; fi',
      `exec ${realGit} "$@"`,
      "",
    ].join("\n"),
  );
  spawnSync("chmod", ["755", join(shim, "git")]);
  try {
    const { runKey, commit } = completeRun(fixture);
    const failing = spawnSync(
      "bun",
      [cliPath, "forge", "--repo", fixture.repo, "--run", runKey, "--bare", fixture.bare],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, PATH: `${shim}:${process.env.PATH ?? ""}` },
      },
    );
    expect(failing.status).toBe(1);
    expect(failing.stdout ?? "").toBe("");
    expect(failing.stderr ?? "").toContain(
      "error: bare: branch could not be created in the destination",
    );
    expect(bareRefs(fixture.bare)).toEqual([]);
    // The object may already be in the destination; that is not a published run.
    const published = forge(fixture, runKey);
    expect(published.code).toBe(0);
    expect(field(published.stdout, "reused")).toBe("false");
    expect(bareRefs(fixture.bare)).toEqual([`refs/heads/patrol/${runKey} ${commit}`]);
  } finally {
    fixture.cleanup();
  }
});

test("a commit with more than one parent is refused even when its tree matches", () => {
  const fixture = makeFixture();
  const indexPath = join(fixture.root, "merge-index");
  try {
    const { runKey, runDir, commit } = completeRun(fixture);
    const env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_INDEX_FILE: indexPath };
    const tree = mustGit(fixture.repo, ["rev-parse", `${commit}^{tree}`]).trim();
    const secondParent = mustGit(fixture.repo, ["rev-parse", `${fixture.base}~1`]).trim();
    const merge = spawnSync(
      "git",
      [
        "-C",
        fixture.repo,
        "commit-tree",
        tree,
        "-p",
        fixture.base,
        "-p",
        secondParent,
        "-m",
        "merge",
      ],
      { encoding: "utf8", env },
    );
    expect(merge.status).toBe(0);
    const mergeCommit = (merge.stdout ?? "").trim();
    expect(
      mustGit(fixture.repo, ["rev-list", "--parents", "-n", "1", mergeCommit]).trim().split(/\s+/),
    ).toHaveLength(3);

    const evidenceFile = join(runDir, "effect", "evidence.json");
    const evidence = JSON.parse(readFileSync(evidenceFile, "utf8")) as Record<string, unknown>;
    writeFileSync(
      evidenceFile,
      `${JSON.stringify({ ...evidence, commit: mergeCommit }, null, 2)}\n`,
      "utf8",
    );
    const result = forge(fixture, runKey);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "error: commit: run evidence commit must have exactly one parent",
    );
    expect(bareRefs(fixture.bare)).toEqual([]);
  } finally {
    rmSync(indexPath, { force: true });
    fixture.cleanup();
  }
});

test("a run state whose base disagrees with the receipt is refused", () => {
  const fixture = makeFixture();
  try {
    const { runKey, runDir } = completeRun(fixture);
    const statePath = join(runDir, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      identity: { base: string };
    } & Record<string, unknown>;
    writeFileSync(
      statePath,
      `${JSON.stringify({ ...state, identity: { ...state.identity, base: "b".repeat(40) } }, null, 2)}\n`,
      "utf8",
    );
    const result = forge(fixture, runKey);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: state: run state base does not match the receipt");
    expect(bareRefs(fixture.bare)).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("a destination that is missing or not bare is refused", () => {
  const fixture = makeFixture();
  try {
    const { runKey } = completeRun(fixture);
    const missing = cli([
      "forge",
      "--repo",
      fixture.repo,
      "--run",
      runKey,
      "--bare",
      join(fixture.root, "absent.git"),
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("error: bare: destination does not exist");

    const plain = join(fixture.root, "plain");
    mustGit(fixture.root, ["init", "-q", plain]);
    const notBare = cli(["forge", "--repo", fixture.repo, "--run", runKey, "--bare", plain]);
    expect(notBare.code).toBe(1);
    expect(notBare.stderr).toContain("error: bare: destination is not a bare repository");
    expect(bareRefs(fixture.bare)).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("an existing branch at another commit is refused and never moved", () => {
  const fixture = makeFixture();
  try {
    const { runKey, commit } = completeRun(fixture);
    const branch = `refs/heads/patrol/${runKey}`;
    const other = spawnSync(
      "git",
      [
        "--git-dir",
        fixture.bare,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        fixture.repo,
        fixture.base,
      ],
      { encoding: "utf8", env: gitEnv() },
    );
    expect(other.status).toBe(0);
    const created = bareGit(fixture.bare, ["update-ref", branch, fixture.base]);
    expect(created.status).toBe(0);

    const result = forge(fixture, runKey);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: ref:");
    expect(bareRefs(fixture.bare)).toEqual([`${branch} ${fixture.base}`]);
    expect(commit).not.toBe(fixture.base);
  } finally {
    fixture.cleanup();
  }
});

test("an invalid run key is refused without touching the destination", () => {
  const fixture = makeFixture();
  try {
    for (const run of ["../../etc", "/etc/passwd", "A".repeat(24), "0".repeat(23)]) {
      const result = cli(["forge", "--repo", fixture.repo, "--run", run, "--bare", fixture.bare]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("error: run: run key is invalid");
      expect(bareRefs(fixture.bare)).toEqual([]);
    }
  } finally {
    fixture.cleanup();
  }
});

test("a run that was never created is refused", () => {
  const fixture = makeFixture();
  try {
    completeRun(fixture);
    const result = forge(fixture, "0".repeat(24));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("error: run: run does not exist");
    expect(bareRefs(fixture.bare)).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("the source repository keeps its own state after publication", () => {
  const fixture = makeFixture();
  try {
    const { runKey, commit, runDir } = completeRun(fixture);
    expect(forge(fixture, runKey).code).toBe(0);
    expect(mustGit(fixture.repo, ["rev-parse", `refs/heads/patrol/${runKey}`]).trim()).toBe(commit);
    expect(existsSync(join(runDir, "effect", "evidence.json"))).toBe(true);
    expect(mustGit(fixture.repo, ["status", "--porcelain"])).toBe("");
    expect(
      mustGit(fixture.repo, ["worktree", "list", "--porcelain"])
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length,
    ).toBe(1);
  } finally {
    fixture.cleanup();
  }
});

test("the repository policy allows three build/review attempts", () => {
  const policy = readFileSync(join(repoRoot, "AGENTS.md"), "utf8");
  expect(policy).toContain("three attempts");
  expect(policy).toContain("1/3");
  expect(policy).not.toContain("two review rounds");
});
