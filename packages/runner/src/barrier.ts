import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Test seam. With `PATROL_BARRIER_DIR` set, the runner announces that it reached `name` by writing
 * `<dir>/<name>.ready`. The runner only waits there when `<dir>/<name>.hold` exists, and resumes when
 * `<dir>/<name>.go` appears (bounded). A test can therefore kill the controller exactly inside a
 * lifecycle window instead of racing a sleep. Without the variable this is a no-op.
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
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.ready`), `${process.pid}\n`, "utf8");
  if (!existsSync(join(dir, `${name}.hold`))) return;
  const proceed = join(dir, `${name}.go`);
  const deadline = Date.now() + WAIT_MS;
  while (!existsSync(proceed) && Date.now() < deadline) sleepSync(POLL_MS);
}
