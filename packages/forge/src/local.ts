import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EVIDENCE_FILE, EVIDENCE_SCHEMA, readEvidence } from "../../runner/src/branch.ts";
import { readState } from "../../runner/src/state.ts";
import { ForgeError } from "./errors.ts";

/**
 * Local forge: publish one completed run into an explicit bare repository.
 *
 * Everything is validated before the destination is touched, so every refusal up to the fetch leaves it exactly as
 * it was. The publication is create-only: the branch is created when it is missing, and a branch that already points
 * at the expected commit is reported as reused instead of being moved.
 *
 * Contract after the fetch: the object transfer can succeed and the ref still not be created — a lost create-only
 * race, or a failure between the two steps — so the destination may keep the commit object without a new branch.
 * From that point the guarantee is about the ref, never the object store: the command either reports the branch at
 * the expected commit (`reused: true`) or fails without creating it. An object without the ref is not a published
 * run: the next invocation of the same publish reuses the object it already has, creates the branch, and reports
 * `reused: false`; only a branch already at that commit reports `reused: true`.
 */
export interface ForgeOptions {
  repo: string;
  run: string;
  bare: string;
}

export interface ForgeOutcome {
  status: "ok";
  reused: boolean;
  runKey: string;
  base: string;
  branch: string;
  commit: string;
  patchSha256: string;
  bare: string;
}

interface Receipt {
  schema: "receipt/1";
  base: string;
  patch: { file: string; sha256: string };
}

const RUN_KEY_PATTERN = /^[0-9a-f]{24}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

function git(cwd: string | null, args: string[], code: string): string {
  const full = cwd === null ? args : ["-C", cwd, ...args];
  try {
    return execFileSync("git", full, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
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
    throw new ForgeError(code, reason);
  }
}

/** Read something the runner wrote, reporting any failure under this command's own code. */
function guard<T>(read: () => T, code: string, message: string): T {
  try {
    return read();
  } catch {
    throw new ForgeError(code, message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readReceipt(file: string): Receipt {
  if (!existsSync(file)) throw new ForgeError("receipt", "run receipt is missing");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new ForgeError("receipt", "run receipt is unreadable");
  }
  if (
    !isRecord(raw) ||
    raw.schema !== "receipt/1" ||
    typeof raw.base !== "string" ||
    !COMMIT_PATTERN.test(raw.base) ||
    !isRecord(raw.patch) ||
    typeof raw.patch.file !== "string" ||
    typeof raw.patch.sha256 !== "string"
  ) {
    throw new ForgeError("receipt", "run receipt is invalid");
  }
  return {
    schema: "receipt/1",
    base: raw.base,
    patch: { file: raw.patch.file, sha256: raw.patch.sha256 },
  };
}

function patchDigest(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Tree produced by applying the run patch over the base commit. */
function patchedTree(repo: string, base: string, patchFile: string): string {
  const indexDir = mkdtempSync(join(tmpdir(), "patrol-forge-index-"));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: join(indexDir, "index") };
  try {
    execFileSync("git", ["-C", repo, "read-tree", base], { env, stdio: "ignore" });
    execFileSync(
      "git",
      ["-C", repo, "apply", "--cached", "--binary", "--whitespace=nowarn", patchFile],
      { env, stdio: "ignore" },
    );
    return execFileSync("git", ["-C", repo, "write-tree"], { env, encoding: "utf8" }).trim();
  } catch {
    throw new ForgeError("commit", "run patch does not apply to the base commit");
  } finally {
    rmSync(indexDir, { recursive: true, force: true });
  }
}

function resolveBare(path: string): string {
  const bare = resolve(path);
  if (!existsSync(bare) || !statSync(bare).isDirectory()) {
    throw new ForgeError("bare", "destination does not exist");
  }
  let bareRepository = "false";
  try {
    bareRepository = git(
      null,
      ["--git-dir", bare, "rev-parse", "--is-bare-repository"],
      "bare",
    ).trim();
  } catch {
    bareRepository = "false";
  }
  if (bareRepository !== "true") {
    throw new ForgeError("bare", "destination is not a bare repository");
  }
  return bare;
}

/** Non-throwing commit lookup: a missing commit must never leak a git message or a machine path. */
function resolveCommit(repo: string, commit: string): string | null {
  try {
    const value = execFileSync(
      "git",
      ["-C", repo, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    return value.toLowerCase();
  } catch {
    return null;
  }
}

function bareRef(bare: string, branch: string): string | null {
  const args = ["--git-dir", bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`];
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
      .trim()
      .toLowerCase();
  } catch {
    return null;
  }
}

export function publishRun(options: ForgeOptions): ForgeOutcome {
  const repo = resolve(options.repo);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    throw new ForgeError("repo", "repository directory does not exist");
  }
  if (!RUN_KEY_PATTERN.test(options.run)) {
    throw new ForgeError("run", "run key is invalid");
  }
  const gitDirectory = resolve(repo, git(repo, ["rev-parse", "--absolute-git-dir"], "repo").trim());
  const runDir = join(gitDirectory, "patrol", "runs", options.run);
  if (!existsSync(runDir)) throw new ForgeError("run", "run does not exist");

  const state = guard(() => readState(runDir), "state", "run state is unreadable");
  if (state === null) throw new ForgeError("state", "run state is missing");
  if (state.status !== "completed") {
    throw new ForgeError("run", `run is not completed: ${state.status}`);
  }

  const effectDir = join(runDir, "effect");
  const patchPath = join(effectDir, "change.patch");
  const receiptPath = join(effectDir, "receipt.json");
  const evidenceFile = join(effectDir, EVIDENCE_FILE);
  if (!existsSync(patchPath)) throw new ForgeError("state", "run patch is missing");

  const receipt = readReceipt(receiptPath);
  if (state.identity.base !== receipt.base) {
    throw new ForgeError("state", "run state base does not match the receipt");
  }
  const patchSha256 = patchDigest(patchPath);
  if (patchSha256 !== receipt.patch.sha256) {
    throw new ForgeError("receipt", "run patch does not match its receipt");
  }

  const evidence = guard(
    () => readEvidence(evidenceFile),
    "evidence",
    "run evidence is unreadable",
  );
  if (evidence === null) throw new ForgeError("evidence", "run evidence is missing");
  if (evidence.schema !== EVIDENCE_SCHEMA) {
    throw new ForgeError("evidence", "run evidence is invalid");
  }
  if (evidence.run !== options.run) {
    throw new ForgeError("evidence", "run evidence belongs to another run");
  }
  if (evidence.base !== receipt.base) {
    throw new ForgeError("evidence", "run evidence base does not match the receipt");
  }
  if (evidence.patch.sha256 !== patchSha256) {
    throw new ForgeError("evidence", "run evidence patch does not match the receipt");
  }

  const commit = evidence.commit;
  if (resolveCommit(repo, commit) !== commit) {
    throw new ForgeError("commit", "run evidence commit is missing from this repository");
  }
  const parents = git(repo, ["rev-list", "--parents", "-n", "1", commit], "commit")
    .trim()
    .split(/\s+/)
    .slice(1);
  if (parents.length !== 1) {
    throw new ForgeError("commit", "run evidence commit must have exactly one parent");
  }
  if (parents[0] !== receipt.base) {
    throw new ForgeError("commit", "run evidence commit does not apply the patch over the base");
  }
  const tree = git(repo, ["rev-parse", `${commit}^{tree}`], "commit").toLowerCase();
  if (tree.trim() !== patchedTree(repo, receipt.base, patchPath)) {
    throw new ForgeError("commit", "run evidence commit tree diverges from the patch");
  }

  const bare = resolveBare(options.bare);
  const branch = evidence.branch;
  if (branch.length === 0 || branch !== `patrol/${options.run}`) {
    throw new ForgeError("evidence", "run evidence branch does not match the run");
  }
  const existing = bareRef(bare, branch);
  if (existing !== null) {
    if (existing !== commit) {
      throw new ForgeError("ref", `branch ${branch} already exists at another commit`);
    }
    return {
      status: "ok",
      reused: true,
      runKey: options.run,
      base: receipt.base,
      branch,
      commit,
      patchSha256,
      bare,
    };
  }

  try {
    execFileSync(
      "git",
      ["--git-dir", bare, "fetch", "--no-tags", "--no-write-fetch-head", repo, commit],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch {
    throw new ForgeError("bare", "run commit could not be published to the destination");
  }
  try {
    execFileSync("git", ["--git-dir", bare, "update-ref", `refs/heads/${branch}`, commit, ""], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    const raced = bareRef(bare, branch);
    if (raced === null) {
      throw new ForgeError("bare", "branch could not be created in the destination");
    }
    if (raced !== commit) {
      throw new ForgeError("ref", `branch ${branch} already exists at another commit`);
    }
    return {
      status: "ok",
      reused: true,
      runKey: options.run,
      base: receipt.base,
      branch,
      commit,
      patchSha256,
      bare,
    };
  }

  return {
    status: "ok",
    reused: false,
    runKey: options.run,
    base: receipt.base,
    branch,
    commit,
    patchSha256,
    bare,
  };
}
