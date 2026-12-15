import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerError } from "./errors.ts";

/** Local branch and the evidence file that records its head for one completed run. */
export const EVIDENCE_FILE = "evidence.json";
export const EVIDENCE_SCHEMA = "evidence/1";

const AUTHOR_NAME = "patrol";
const AUTHOR_EMAIL = "patrol@patrol.invalid";

export interface Evidence {
  schema: typeof EVIDENCE_SCHEMA;
  run: string;
  base: string;
  branch: string;
  commit: string;
  patch: { file: string; sha256: string };
}

export interface BranchOutcome {
  branch: string;
  commit: string;
  evidencePath: string;
}

function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra };
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      env: gitEnv(env),
    });
  } catch (error) {
    const failure = error as { stderr?: string | Buffer; message?: string };
    const stderr =
      typeof failure.stderr === "string"
        ? failure.stderr
        : failure.stderr
          ? new TextDecoder().decode(failure.stderr)
          : "";
    const reason = stderr.trim().split("\n")[0] || failure.message?.split("\n")[0] || "git failed";
    throw new RunnerError("branch", reason);
  }
}

/** Branch name for a run key: stable, so a second invocation reuses the same branch. */
export function branchName(runKey: string): string {
  return `patrol/${runKey}`;
}

export function evidencePath(runDir: string): string {
  return join(runDir, "effect", EVIDENCE_FILE);
}

/**
 * Commit that applies the run patch over the base.
 *
 * The commit is a pure function of the base tree, the patch and the base commit's timestamp: author and
 * committer dates are pinned to the base commit's own time, so recreating a deleted branch reproduces the
 * exact same object instead of a new commit.
 */
function commitPatch(
  repo: string,
  base: string,
  patchFile: string,
  patchSha256: string,
  runKey: string,
): string {
  const timestamp = git(repo, ["show", "-s", "--format=%ct", base]).trim();
  if (!/^\d+$/.test(timestamp)) throw new RunnerError("branch", "base commit has no timestamp");
  const date = `${timestamp} +0000`;
  const indexDir = mkdtempSync(join(tmpdir(), "patrol-index-"));
  const env: NodeJS.ProcessEnv = {
    GIT_INDEX_FILE: join(indexDir, "index"),
    GIT_AUTHOR_NAME: AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: AUTHOR_EMAIL,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
  try {
    git(repo, ["read-tree", base], env);
    git(repo, ["apply", "--cached", "--binary", "--whitespace=nowarn", patchFile], env);
    const tree = git(repo, ["write-tree"], env).trim();
    const message = `patrol: apply run ${runKey}\n\npatch-sha256: ${patchSha256}\n`;
    return git(repo, ["commit-tree", tree, "-p", base, "-m", message], env).trim().toLowerCase();
  } finally {
    rmSync(indexDir, { recursive: true, force: true });
  }
}

function resolveRef(repo: string, branch: string): string | null {
  try {
    return git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
      .trim()
      .toLowerCase();
  } catch {
    return null;
  }
}

function createRef(repo: string, branch: string, commit: string): void {
  // Empty old value: update-ref only creates the ref when it does not exist yet.
  git(repo, ["update-ref", `refs/heads/${branch}`, commit, ""]);
}

/**
 * Fresh-run preflight: a branch already pointing at a different commit is never overwritten.
 * The ref itself is created only on the completed path, after `effect/` is renamed and `completed` is written.
 */
export function assertBranchAvailable(
  repo: string,
  runKey: string,
  base: string,
  patchFile: string,
  patchSha256: string,
): void {
  const branch = branchName(runKey);
  const existing = resolveRef(repo, branch);
  if (existing === null) return;
  const expected = commitPatch(repo, base, patchFile, patchSha256, runKey);
  if (existing !== expected) {
    throw new RunnerError("branch", `local branch ${branch} already exists at another commit`);
  }
  throw new RunnerError("state", `local branch ${branch} already exists without run evidence`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readEvidence(file: string): Evidence | null {
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new RunnerError("state", "run evidence is unreadable");
  }
  if (
    !isRecord(raw) ||
    raw.schema !== EVIDENCE_SCHEMA ||
    typeof raw.run !== "string" ||
    typeof raw.base !== "string" ||
    typeof raw.branch !== "string" ||
    typeof raw.commit !== "string" ||
    !/^[0-9a-f]{40}$/i.test(raw.commit) ||
    !isRecord(raw.patch) ||
    typeof raw.patch.file !== "string" ||
    typeof raw.patch.sha256 !== "string"
  ) {
    throw new RunnerError("state", "run evidence is invalid");
  }
  return {
    schema: EVIDENCE_SCHEMA,
    run: raw.run,
    base: raw.base,
    branch: raw.branch,
    commit: raw.commit.toLowerCase(),
    patch: { file: raw.patch.file, sha256: raw.patch.sha256 },
  };
}

export function writeEvidence(directory: string, evidence: Evidence): void {
  const file = join(directory, EVIDENCE_FILE);
  writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function makeEvidence(
  runKey: string,
  base: string,
  patchSha256: string,
  commit: string,
): Evidence {
  return {
    schema: EVIDENCE_SCHEMA,
    run: runKey,
    base,
    branch: branchName(runKey),
    commit,
    patch: { file: "change.patch", sha256: patchSha256 },
  };
}

/**
 * Reopen path: verify that the existing branch is at the commit expected for this run patch, and that
 * the evidence file describes it. A missing branch is recreated create-only; a branch at another commit
 * or a branch without evidence is refused instead of adopting whatever commit the branch points at.
 */
export function ensureExisting(
  repo: string,
  runDir: string,
  runKey: string,
  base: string,
  patchFile: string,
  patchSha256: string,
): BranchOutcome {
  const file = evidencePath(runDir);
  const branch = branchName(runKey);
  const expected = commitPatch(repo, base, patchFile, patchSha256, runKey);
  const stored = readEvidence(file);
  if (stored !== null && stored.commit !== expected) {
    throw new RunnerError("state", "run evidence does not match the run patch");
  }
  const resolved = resolveRef(repo, branch);
  if (resolved !== null) {
    if (resolved !== expected) {
      throw new RunnerError("branch", `local branch ${branch} already exists at another commit`);
    }
    if (stored === null) {
      throw new RunnerError("state", `local branch ${branch} exists without run evidence`);
    }
  } else {
    createRef(repo, branch, expected);
  }
  const evidence: Evidence = makeEvidence(runKey, base, patchSha256, expected);
  const consistent =
    stored !== null &&
    stored.run === evidence.run &&
    stored.base === evidence.base &&
    stored.branch === evidence.branch &&
    stored.commit === evidence.commit &&
    stored.patch.file === evidence.patch.file &&
    stored.patch.sha256 === evidence.patch.sha256;
  if (!consistent) writeEvidence(join(runDir, "effect"), evidence);
  return { branch: evidence.branch, commit: expected, evidencePath: file };
}
