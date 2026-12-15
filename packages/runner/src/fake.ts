import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { RESULT_SCHEMA, type TaskIdentity } from "../../core/src/result.ts";
import { RunnerError } from "./errors.ts";

export const DEFAULT_TARGET = "patrol-note.md";

export interface FakeTurnInput {
  workspace: string;
  task: TaskIdentity;
}

export interface FakeTurnOutput {
  result: unknown;
  path: string;
}

export interface FakeControls {
  delayMs: number;
  ignoreTerm: boolean;
  holdAfterEffectMs: number;
}

function readOverride(workspace: string): Record<string, unknown> {
  const file = join(workspace, ".patrol", "fake.json");
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new RunnerError("fake", "fake fixture override is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RunnerError("fake", "fake fixture override must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function readFixtureControls(workspace: string): FakeControls {
  const override = readOverride(workspace);
  const numberValue = (key: string): number => {
    const value = override[key];
    if (value === undefined) return 0;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new RunnerError("fake", `${key} must be a non-negative number`);
    }
    return Math.floor(value);
  };
  if (override.ignoreTerm !== undefined && typeof override.ignoreTerm !== "boolean") {
    throw new RunnerError("fake", "ignoreTerm must be a boolean");
  }
  return {
    delayMs: numberValue("delayMs"),
    ignoreTerm: override.ignoreTerm === true,
    holdAfterEffectMs: numberValue("holdAfterEffectMs"),
  };
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function safeTarget(
  workspace: string,
  raw: string,
): { relativePath: string; absolutePath: string } {
  if (
    raw.length === 0 ||
    raw.includes("\\") ||
    raw.includes("\0") ||
    raw.startsWith("/") ||
    /^[A-Za-z]:/.test(raw)
  ) {
    throw new RunnerError("path", "target path must be a safe repository-relative path");
  }
  const segments = raw.split("/");
  if (
    segments.some((segment) => segment === "" || segment === "." || segment === "..") ||
    segments[0] === ".git"
  ) {
    throw new RunnerError("path", "target path must be a safe repository-relative path");
  }
  const root = resolve(workspace);
  const absolutePath = resolve(root, ...segments);
  const rel = relative(root, absolutePath);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    throw new RunnerError("path", "target path must stay inside the workspace");
  }
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    if (isSymlink(current)) {
      throw new RunnerError("path", "target path cannot traverse a symlink");
    }
  }
  return { relativePath: segments.join("/"), absolutePath };
}

export function executeFakeTurn(input: FakeTurnInput): FakeTurnOutput {
  const override = readOverride(input.workspace);
  const rawTarget = typeof override.path === "string" ? override.path : DEFAULT_TARGET;
  const target = safeTarget(input.workspace, rawTarget);
  const content =
    typeof override.content === "string"
      ? override.content
      : `# Patrol fake turn\n\nTask ${input.task.id}.\n`;
  mkdirSync(dirname(target.absolutePath), { recursive: true });
  writeFileSync(target.absolutePath, content, "utf8");
  const has = (key: string): boolean => Object.hasOwn(override, key);
  const result: Record<string, unknown> = {
    schema: has("schema") ? override.schema : RESULT_SCHEMA,
    task: has("task") ? override.task : input.task,
    candidate: has("candidate") ? override.candidate : input.task.candidate,
    category: has("category") ? override.category : "review",
    score: has("score") ? override.score : 4,
    findings: has("findings")
      ? override.findings
      : [
          {
            path: target.relativePath,
            line: 1,
            severity: "non-blocking",
            message: "Deterministic fake turn.",
          },
        ],
  };
  return { result, path: target.relativePath };
}
