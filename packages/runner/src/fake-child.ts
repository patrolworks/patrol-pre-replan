import { readFileSync, writeFileSync } from "node:fs";
import type { TaskIdentity } from "../../core/src/result.ts";
import { RunnerError } from "./errors.ts";
import { executeFakeTurn, readFixtureControls } from "./fake.ts";

interface TurnConfig {
  runDir: string;
  workspace: string;
  task: TaskIdentity;
  resultPath: string;
  errorPath: string;
  readyPath: string;
  identityPath: string;
}

interface ChildIdentity {
  schema: "child/1";
  pid: number;
  runDir: string;
  token: string;
}

async function main(): Promise<void> {
  const configPath = process.argv[2];
  if (configPath === undefined) throw new Error("missing turn config");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as TurnConfig;
  try {
    const token = process.env.PATROL_TURN_TOKEN ?? "";
    const identity: ChildIdentity = {
      schema: "child/1",
      pid: process.pid,
      runDir: config.runDir,
      token,
    };
    writeFileSync(config.identityPath, `${JSON.stringify(identity, null, 2)}\n`, "utf8");
    const controls = readFixtureControls(config.workspace);
    if (controls.ignoreTerm) process.on("SIGTERM", () => undefined);
    writeFileSync(config.readyPath, "ready\n", "utf8");
    if (controls.delayMs > 0) {
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, controls.delayMs));
    }
    const output = executeFakeTurn({ workspace: config.workspace, task: config.task });
    writeFileSync(config.resultPath, JSON.stringify(output.result), "utf8");
    process.exit(0);
  } catch (error) {
    const code = error instanceof RunnerError ? error.code : "fake";
    const message = error instanceof Error ? error.message : "fake turn failed";
    writeFileSync(config.errorPath, JSON.stringify({ code, message }), "utf8");
    process.exit(1);
  }
}

await main();
