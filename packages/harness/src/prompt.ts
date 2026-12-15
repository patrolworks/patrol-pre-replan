import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskIdentity } from "../../core/src/result.ts";
import { HarnessError } from "./errors.ts";

export const REVIEW_PROMPT_ID = "review-turn/1";
export const REVIEW_PROMPT_FILE = join(import.meta.dir, "../prompts/review-turn.v1.md");
export const CANONICAL_RESULT_FILE = join(import.meta.dir, "../examples/result-review.v1.json");

/** Version 2 reviews a context package instead of an editable worktree. Version 1 stays accepted. */
export const REVIEW_PROMPT_V2_ID = "review-turn/2";
export const REVIEW_PROMPT_V2_FILE = join(import.meta.dir, "../prompts/review-turn.v2.md");
export const CANONICAL_RESULT_V2_FILE = join(import.meta.dir, "../examples/result-review.v2.json");
export const CANONICAL_CONTEXT_FILE = join(import.meta.dir, "../examples/context-package.v1.json");

/** Task and card values used by the offline preflight against the canonical example. */
export const PREFLIGHT_TASK: TaskIdentity = {
  id: "preflight-task-1",
  base: "0123456789abcdef0123456789abcdef01234567",
  candidate: "review-1",
};
export const PREFLIGHT_BRIEF = "Add a deterministic note to patrol-note.md.";
export const PREFLIGHT_ALLOW: readonly string[] = ["patrol-note.md"];

export interface ReviewPromptInput {
  task: TaskIdentity;
  brief: string;
  allow: readonly string[];
}

const REQUIRED_SLOTS = [
  "TASK_ID",
  "TASK_BASE",
  "TASK_CANDIDATE",
  "CARD_BRIEF",
  "CARD_ALLOWLIST",
  "RESULT_EXAMPLE",
] as const;

const PLACEHOLDER_PATTERN = /\{\{[^{}]*\}\}/;

export function loadReviewPromptTemplate(): string {
  try {
    return readFileSync(REVIEW_PROMPT_FILE, "utf8");
  } catch {
    throw new HarnessError("prompt", "review prompt could not be read");
  }
}

export function loadCanonicalResultText(): string {
  try {
    return readFileSync(CANONICAL_RESULT_FILE, "utf8");
  } catch {
    throw new HarnessError("example", "canonical result example could not be read");
  }
}

/** Reject an unresolved template placeholder without echoing its value. */
export function assertNoPlaceholders(text: string, label: "prompt" | "example" | "result"): void {
  if (PLACEHOLDER_PATTERN.test(text)) {
    const message =
      label === "prompt"
        ? "prompt contains an unresolved placeholder"
        : label === "example"
          ? "result example contains an unresolved placeholder"
          : "result contains an unresolved placeholder";
    throw new HarnessError("placeholder", message);
  }
}

function readText(file: string, code: "prompt" | "example", message: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    throw new HarnessError(code, message);
  }
}

export function loadReviewPromptV2Template(): string {
  return readText(REVIEW_PROMPT_V2_FILE, "prompt", "review prompt could not be read");
}

export function loadCanonicalResultV2Text(): string {
  return readText(
    CANONICAL_RESULT_V2_FILE,
    "example",
    "canonical result example could not be read",
  );
}

export function loadCanonicalContextText(): string {
  return readText(CANONICAL_CONTEXT_FILE, "example", "canonical context package could not be read");
}

function renderSlots(
  template: string,
  required: readonly string[],
  values: Record<string, string>,
): string {
  for (const slot of required) {
    if (!template.includes(`{{${slot}}}`)) {
      throw new HarnessError("prompt", `prompt template is missing required placeholder: ${slot}`);
    }
  }
  let rendered = template;
  for (const [slot, value] of Object.entries(values)) {
    rendered = rendered.split(`{{${slot}}}`).join(value);
  }
  assertNoPlaceholders(rendered, "prompt");
  return rendered;
}

export interface ReviewPromptV2Input extends ReviewPromptInput {
  contextPackage: string;
}

const REQUIRED_SLOTS_V2 = [...REQUIRED_SLOTS, "CONTEXT_PACKAGE"] as const;

export function renderPromptTemplateV2(
  template: string,
  input: ReviewPromptV2Input,
  exampleText: string,
): string {
  const allowlist =
    input.allow.length === 0 ? "(none)" : input.allow.map((path) => `- ${path}`).join("\n");
  return renderSlots(template, REQUIRED_SLOTS_V2, {
    TASK_ID: input.task.id,
    TASK_BASE: input.task.base,
    TASK_CANDIDATE: input.task.candidate,
    CARD_BRIEF: input.brief,
    CARD_ALLOWLIST: allowlist,
    CONTEXT_PACKAGE: input.contextPackage.trimEnd(),
    RESULT_EXAMPLE: exampleText.trim(),
  });
}

export function renderPromptTemplate(
  template: string,
  input: ReviewPromptInput,
  exampleText: string,
): string {
  for (const slot of REQUIRED_SLOTS) {
    if (!template.includes(`{{${slot}}}`)) {
      throw new HarnessError("prompt", `prompt template is missing required placeholder: ${slot}`);
    }
  }
  const allowlist =
    input.allow.length === 0 ? "(none)" : input.allow.map((path) => `- ${path}`).join("\n");
  const values: Record<string, string> = {
    TASK_ID: input.task.id,
    TASK_BASE: input.task.base,
    TASK_CANDIDATE: input.task.candidate,
    CARD_BRIEF: input.brief,
    CARD_ALLOWLIST: allowlist,
    RESULT_EXAMPLE: exampleText.trim(),
  };
  let rendered = template;
  for (const [slot, value] of Object.entries(values)) {
    rendered = rendered.split(`{{${slot}}}`).join(value);
  }
  assertNoPlaceholders(rendered, "prompt");
  return rendered;
}
