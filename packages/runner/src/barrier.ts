import { existsSync, lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RunnerError } from "./errors.ts";

const RELEASE_TIMEOUT_MS = 15000;

/**
 * Deterministic test barrier. It is active only when PATROL_TEST_BARRIER_DIR names a private
 * (owner-only) directory created by the test. The ready marker is create-only and never truncates
 * an existing file.
 */
export async function barrierPoint(name: string): Promise<void> {
  const directory = process.env.PATROL_TEST_BARRIER_DIR;
  if (directory === undefined || directory.length === 0) return;
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(directory);
  } catch {
    throw new RunnerError("state", "test barrier directory is invalid");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new RunnerError("state", "test barrier directory is invalid");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new RunnerError("state", "test barrier directory is invalid");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new RunnerError("state", "test barrier directory is not private");
  }
  const ready = join(directory, `${name}.ready`);
  const release = join(directory, `${name}.release`);
  const failure = join(directory, `${name}.fail`);
  if (existsSync(failure)) {
    throw new RunnerError("state", `test barrier ${name} was failed by the test`);
  }
  try {
    writeFileSync(ready, "ready\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new RunnerError("state", "test barrier marker already exists");
    }
    throw new RunnerError("state", "test barrier marker could not be created");
  }
  const deadline = Date.now() + RELEASE_TIMEOUT_MS;
  while (!existsSync(release)) {
    if (existsSync(failure)) {
      throw new RunnerError("state", `test barrier ${name} was failed by the test`);
    }
    if (Date.now() >= deadline) throw new RunnerError("state", "test barrier timed out");
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, 10));
  }
}
