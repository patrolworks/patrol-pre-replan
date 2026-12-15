import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Card, isAllowedPath, parseCard } from "../../core/src/card.ts";
import { type ParsedResult, parseResult, type TaskIdentity } from "../../core/src/result.ts";
import { RunnerError } from "./errors.ts";
import { runFakeTurn } from "./fake.ts";

export interface RunOptions {
  repo: string;
  card: string;
}

export interface RunOutcome {
  base: string;
  task: TaskIdentity;
  parsed: ParsedResult;
  patchPath: string;
  receiptPath: string;
  outputDir: string;
}

function git(cwd: string, args: string[], errorCode = "repo"): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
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
    throw new RunnerError(errorCode, reason);
  }
}

function taskIdentity(card: Card): TaskIdentity {
  const digest = createHash("sha256").update(`${card.base}\n${card.brief}`).digest("hex");
  return { id: digest.slice(0, 16), base: card.base, candidate: "fake-1" };
}

export function runCard(options: RunOptions): RunOutcome {
  const repo = resolve(options.repo);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    throw new RunnerError("repo", "repository directory does not exist");
  }
  let cardText: string;
  try {
    cardText = readFileSync(options.card, "utf8");
  } catch {
    throw new RunnerError("card", "card file cannot be read");
  }
  const card = parseCard(cardText);
  const head = git(repo, ["rev-parse", "--verify", "HEAD"]).trim().toLowerCase();
  if (head !== card.base) {
    throw new RunnerError("base", `card base ${card.base} does not match repository HEAD ${head}`);
  }
  const task = taskIdentity(card);
  const workRoot = mkdtempSync(join(tmpdir(), "patrol-turn-"));
  const workspace = join(workRoot, "workspace");
  let worktreeAdded = false;
  try {
    git(repo, ["worktree", "add", "--detach", "--quiet", workspace, card.base], "base");
    worktreeAdded = true;
    const turn = runFakeTurn({ workspace, task });
    const parsed = parseResult(task, turn.result);
    git(workspace, ["add", "-A"]);
    const changed = git(workspace, ["diff", "--cached", "--name-only", "-z"])
      .split("\u0000")
      .filter((name) => name !== "");
    if (changed.length === 0) {
      throw new RunnerError("result", "the fake turn produced no change");
    }
    for (const path of changed) {
      if (!isAllowedPath(path, card.allow)) {
        throw new RunnerError("path", `path is outside the card allowlist: ${path}`);
      }
    }
    const patch = git(workspace, ["diff", "--cached", "--no-ext-diff", "--binary"]);
    if (patch.length === 0) {
      throw new RunnerError("result", "the fake turn produced an empty patch");
    }
    const outputDir = mkdtempSync(join(tmpdir(), "patrol-run-"));
    const patchPath = join(outputDir, "change.patch");
    const receiptPath = join(outputDir, "receipt.json");
    const patchSha256 = createHash("sha256").update(patch).digest("hex");
    const receipt = {
      schema: "receipt/1",
      task: task.id,
      base: task.base,
      candidate: parsed.candidate,
      category: parsed.category,
      score: parsed.score,
      findings: parsed.findings.length,
      patch: { file: "change.patch", sha256: patchSha256 },
    };
    writeFileSync(patchPath, patch, "utf8");
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    return {
      base: task.base,
      task,
      parsed,
      patchPath,
      receiptPath,
      outputDir,
    };
  } finally {
    if (worktreeAdded) {
      try {
        git(repo, ["worktree", "remove", "--force", workspace], "workspace");
      } catch {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
    rmSync(workRoot, { recursive: true, force: true });
  }
}
