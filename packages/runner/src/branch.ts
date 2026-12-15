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

/**
 * Point `refs/heads/<branch>` at the commit that applies the patch, without touching the checkout.
 *
 * Idempotent: an existing branch already at that commit is left alone. A branch at any other commit
 * belongs to someone else and is never moved.
 */
export function ensureBranch(
  repo: string,
  runKey: string,
  base: string,
  patchFile: string,
  patchSha256: string,
): { branch: string; commit: string } {
  const branch = branchName(runKey);
  const commit = commitPatch(repo, base, patchFile, patchSha256, runKey);
  const existing = resolveRef(repo, branch);
  if (existing === commit) return { branch, commit };
  if (existing !== null) {
    throw new RunnerError("branch", `local branch ${branch} already exists at another commit`);
  }
  git(repo, ["update-ref", `refs/heads/${branch}`, commit]);
  return { branch, commit };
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
 * Reopen path: make sure the recorded branch still exists at the recorded commit and that the evidence
 * file describes it, writing the file back if it was lost. Nothing is recomputed when it is consistent.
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
  const stored = readEvidence(file);
  const resolved = resolveRef(repo, branch);
  let commit: string;
  if (resolved !== null) {
    // The branch is the source of truth; a branch at any other commit belongs to someone else.
    if (stored !== null && stored.commit !== resolved) {
      throw new RunnerError("branch", `local branch ${branch} already exists at another commit`);
    }
    commit = resolved;
  } else {
    commit = commitPatch(repo, base, patchFile, patchSha256, runKey);
    git(repo, ["update-ref", `refs/heads/${branch}`, commit]);
  }
  const evidence: Evidence = makeEvidence(runKey, base, patchSha256, commit);
  const consistent =
    stored !== null &&
    stored.run === evidence.run &&
    stored.base === evidence.base &&
    stored.branch === evidence.branch &&
    stored.commit === evidence.commit &&
    stored.patch.file === evidence.patch.file &&
    stored.patch.sha256 === evidence.patch.sha256;
  if (!consistent) writeEvidence(join(runDir, "effect"), evidence);
  return { branch: evidence.branch, commit, evidencePath: file };
}
