import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * Test seam. With `PATROL_BARRIER_DIR` set to an absolute directory, the runner announces that it reached
 * `name` by writing `<dir>/<name>.ready`. The runner only waits there when `<dir>/<name>.hold` exists, and
 * resumes when `<dir>/<name>.go` appears (bounded). A test can therefore kill the controller exactly inside
 * a lifecycle window instead of racing a sleep. Without the variable this is a no-op, and the channel never
 * leaves the directory the test named.
 */
export const BARRIER_ENV = "PATROL_BARRIER_DIR";

const WAIT_MS = 15_000;
const POLL_MS = 10;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function barrier(name: string): void {
  const dir = process.env[BARRIER_ENV];
  if (dir === undefined || dir === "") return;
  if (!isAbsolute(dir)) throw new Error("PATROL_BARRIER_DIR must be an absolute path");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const failure = join(dir, `${name}.fail`);
  if (existsSync(failure)) throw new Error(`barrier ${name}: failure requested by the test`);
  writeFileSync(join(dir, `${name}.ready`), `${process.pid}\n`, "utf8");
  if (!existsSync(join(dir, `${name}.hold`))) return;
  const proceed = join(dir, `${name}.go`);
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (existsSync(failure)) throw new Error(`barrier ${name}: failure requested by the test`);
    if (existsSync(proceed)) return;
    sleepSync(POLL_MS);
  }
}
