import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerError } from "./errors.ts";

/**
 * Turn directories live in a private root bound to one repository. The run key comes from the card alone,
 * so two checkouts of the same commit share it; binding the root to the repository's Git directory keeps
 * one checkout from ever discovering, and deleting, another checkout's turn directory.
 */
export const TURN_ROOT_SCHEMA = "turn-root/1";
export const TURN_ROOT_PREFIX = "patrol-turn-";
export const TURN_OWNER_FILE = "owner.json";

export interface TurnRoot {
  root: string;
  repository: string;
}

interface OwnerRecord {
  schema: string;
  repository: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new RunnerError("state", "repository git directory is unreadable");
  }
}

export function turnRootFor(gitDir: string): TurnRoot {
  const repository = canonical(gitDir);
  const id = createHash("sha256").update(repository).digest("hex").slice(0, 16);
  let base: string;
  try {
    base = realpathSync(tmpdir());
  } catch {
    throw new RunnerError("state", "system temporary directory is unreadable");
  }
  return { root: join(base, `${TURN_ROOT_PREFIX}${id}`), repository };
}

function readOwner(root: string): OwnerRecord | null {
  const file = join(root, TURN_OWNER_FILE);
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new RunnerError("state", "turn directory root owner record is unreadable");
  }
  if (
    !isRecord(parsed) ||
    parsed.schema !== TURN_ROOT_SCHEMA ||
    typeof parsed.repository !== "string"
  ) {
    throw new RunnerError("state", "turn directory root owner record is invalid");
  }
  return { schema: TURN_ROOT_SCHEMA, repository: parsed.repository };
}

/**
 * Refuse to work in a root that is not demonstrably this repository's. A root without an owner record is
 * still ours to claim: it can only be a leftover of an interrupted claim.
 */
export function assertTurnRootOwner(turnRoot: TurnRoot): void {
  if (!existsSync(turnRoot.root)) return;
  const owner = readOwner(turnRoot.root);
  if (owner !== null && owner.repository !== turnRoot.repository) {
    throw new RunnerError("state", "turn directory root belongs to another repository");
  }
}

/** Create the private root for this repository and record its owner, once. */
export function prepareTurnRoot(turnRoot: TurnRoot): void {
  mkdirSync(turnRoot.root, { recursive: true, mode: 0o700 });
  const file = join(turnRoot.root, TURN_OWNER_FILE);
  const record = `${JSON.stringify({ schema: TURN_ROOT_SCHEMA, repository: turnRoot.repository }, null, 2)}\n`;
  try {
    writeFileSync(file, record, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new RunnerError("state", "turn directory root owner record cannot be written");
    }
  }
  const owner = readOwner(turnRoot.root);
  if (owner === null || owner.repository !== turnRoot.repository) {
    throw new RunnerError("state", "turn directory root belongs to another repository");
  }
}

export function removeTurnRoot(turnRoot: TurnRoot): void {
  rmSync(turnRoot.root, { recursive: true, force: true });
}
