import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RunnerError } from "./errors.ts";

export const TURN_OWNER_SCHEMA = "turn-owner/1";
const OWNER_FILE = "owner.json";
const WORKSPACE_NAME = "workspace";

export interface TurnPaths {
  root: string;
  turnDir: string;
  workspace: string;
  ownerFile: string;
}

export interface TurnStatePaths {
  workRoot: string | null;
  workspace: string | null;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new RunnerError("state", "turn root path cannot be inspected");
  }
}

function ensurePrivateDirectory(directory: string, label: string): void {
  if (lstatOrNull(directory) === null) {
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw new RunnerError("state", `${label} could not be created`);
      }
    }
  }
  const stat = lstatOrNull(directory);
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new RunnerError("state", `${label} is invalid`);
  }
  if ((Number(stat.mode) & 0o077) !== 0) {
    throw new RunnerError("state", `${label} is not private`);
  }
}

/** Stable private turn root derived from the canonical Git directory of this repository. */
export function turnRoot(gitDir: string): string {
  return join(gitDir, "patrol", "turns");
}

export function turnPaths(gitDir: string, runKey: string): TurnPaths {
  const root = turnRoot(gitDir);
  const turnDir = join(root, runKey);
  return {
    root,
    turnDir,
    workspace: join(turnDir, WORKSPACE_NAME),
    ownerFile: join(turnDir, OWNER_FILE),
  };
}

function writeOwnerAtomic(paths: TurnPaths, gitDir: string, runKey: string): void {
  const owner = {
    schema: TURN_OWNER_SCHEMA,
    run: runKey,
    repo: gitDir,
    root: paths.root,
  };
  const temp = join(paths.turnDir, `.owner-${process.pid}-${Date.now()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(owner, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  try {
    linkSync(temp, paths.ownerFile);
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      throw new RunnerError("state", "turn owner evidence already exists");
    }
    throw new RunnerError("state", "turn owner evidence could not be published");
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Acquire this run's private turn directory and publish its owner evidence before any resource. */
export function acquireTurnDir(gitDir: string, runKey: string): TurnPaths {
  const paths = turnPaths(gitDir, runKey);
  ensurePrivateDirectory(join(gitDir, "patrol"), "turn root parent");
  ensurePrivateDirectory(paths.root, "turn root");
  let created = false;
  try {
    mkdirSync(paths.turnDir, { mode: 0o700 });
    created = true;
    const stat = lstatOrNull(paths.turnDir);
    if (
      stat === null ||
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      (Number(stat.mode) & 0o077) !== 0
    ) {
      throw new RunnerError("state", "turn directory is invalid");
    }
    writeOwnerAtomic(paths, gitDir, runKey);
  } catch (error) {
    if (created) {
      try {
        rmdirSync(paths.turnDir);
      } catch {
        // Leave a non-empty directory for explicit ownership review instead of deleting unknown content.
      }
    }
    if (error instanceof RunnerError) throw error;
    if (errorCode(error) === "EEXIST") {
      throw new RunnerError("state", "turn directory already exists");
    }
    throw new RunnerError("state", "turn directory could not be acquired");
  }
  return paths;
}

function validatePersistedPaths(paths: TurnPaths, state: TurnStatePaths): void {
  if (state.workRoot === null) {
    if (state.workspace !== null) {
      throw new RunnerError("state", "run workspace path is invalid");
    }
    return;
  }
  if (state.workRoot !== paths.turnDir) {
    throw new RunnerError("state", "run work root path is invalid");
  }
  if (state.workspace !== null && state.workspace !== paths.workspace) {
    throw new RunnerError("state", "run workspace path is invalid");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verify ownership of the run's turn directory in the stable root before any cleanup.
 * Returns null when the root or the run entry does not exist. Any root, entry or owner evidence
 * that cannot be verified is refused with an explicit error and nothing is removed.
 */
export function resolveOwnedTurn(
  gitDir: string,
  runKey: string,
  state: TurnStatePaths,
): TurnPaths | null {
  const paths = turnPaths(gitDir, runKey);
  validatePersistedPaths(paths, state);
  const parentStat = lstatOrNull(join(gitDir, "patrol"));
  if (parentStat === null) return null;
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new RunnerError("state", "turn root parent is invalid");
  }
  if ((Number(parentStat.mode) & 0o077) !== 0) {
    throw new RunnerError("state", "turn root parent is not private");
  }
  const rootStat = lstatOrNull(paths.root);
  if (rootStat === null) return null;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new RunnerError("state", "turn root is invalid");
  }
  if ((Number(rootStat.mode) & 0o077) !== 0) {
    throw new RunnerError("state", "turn root is not private");
  }
  let entries: string[];
  try {
    entries = readdirSync(paths.root);
  } catch {
    throw new RunnerError("state", "turn root cannot be inventoried");
  }
  if (!entries.includes(runKey)) return null;
  const dirStat = lstatOrNull(paths.turnDir);
  if (dirStat === null) {
    throw new RunnerError("state", "turn directory cannot be inspected");
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new RunnerError("state", "turn directory is invalid");
  }
  if ((Number(dirStat.mode) & 0o077) !== 0) {
    throw new RunnerError("state", "turn directory is not private");
  }
  const ownerStat = lstatOrNull(paths.ownerFile);
  if (ownerStat === null) {
    throw new RunnerError("state", "turn owner evidence is missing");
  }
  if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) {
    throw new RunnerError("state", "turn owner evidence is invalid");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(paths.ownerFile, "utf8"));
  } catch {
    throw new RunnerError("state", "turn owner evidence is unreadable");
  }
  if (
    !isRecord(raw) ||
    raw.schema !== TURN_OWNER_SCHEMA ||
    raw.run !== runKey ||
    raw.repo !== gitDir ||
    raw.root !== paths.root
  ) {
    throw new RunnerError("state", "turn owner evidence is invalid");
  }
  return paths;
}
