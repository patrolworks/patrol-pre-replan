import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { ResultError } from "../../packages/core/src/result.ts";
import { parseContextPackage } from "../../packages/harness/src/context.ts";
import { HarnessError } from "../../packages/harness/src/errors.ts";
import { runPreflight, runPreflightV2 } from "../../packages/harness/src/preflight.ts";
import {
  CANONICAL_CONTEXT_FILE,
  CANONICAL_RESULT_V2_FILE,
  loadCanonicalContextText,
  loadCanonicalResultV2Text,
  loadReviewPromptV2Template,
  REVIEW_PROMPT_V2_FILE,
  REVIEW_PROMPT_V2_ID,
} from "../../packages/harness/src/prompt.ts";

const PLACEHOLDER_PATTERN = /\{\{[^{}]*\}\}/;

interface MutableResult {
  schema: string;
  task: { id: string; base: string; candidate: string };
  candidate: string;
  category: string;
  score: number;
  findings: Array<Record<string, unknown>>;
}

function canonicalResult(): MutableResult {
  return JSON.parse(loadCanonicalResultV2Text()) as MutableResult;
}

function canonicalContext(): Record<string, unknown> {
  return JSON.parse(loadCanonicalContextText()) as Record<string, unknown>;
}

function errorCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof HarnessError || error instanceof ResultError) return error.code;
    throw error;
  }
  return "none";
}

describe("review-turn/2 preflight", () => {
  test("the versioned prompt, the canonical package and the example all pass offline", () => {
    expect(existsSync(REVIEW_PROMPT_V2_FILE)).toBe(true);
    expect(existsSync(CANONICAL_RESULT_V2_FILE)).toBe(true);
    expect(existsSync(CANONICAL_CONTEXT_FILE)).toBe(true);
    const outcome = runPreflightV2();
    expect(outcome.promptId).toBe(REVIEW_PROMPT_V2_ID);
    expect(outcome.example.schema).toBe("result/1");
    expect(outcome.context.schema).toBe("context/1");
    expect(outcome.prompt).toContain("context/1 base 0123456789abcdef0123456789abcdef01234567");
    expect(outcome.prompt).toContain("--- patrol-note.md");
    expect(outcome.prompt).toContain(outcome.example.task.id);
    expect(outcome.prompt).not.toMatch(PLACEHOLDER_PATTERN);
  });

  test("the rendered prompt carries no machine path and no edit or commit instruction", () => {
    const outcome = runPreflightV2();
    // Built at runtime so the repository itself carries no machine path literal.
    const sharedTempPrefix = `/${"tmp"}/`;
    expect(outcome.prompt).not.toContain(sharedTempPrefix);
    expect(outcome.prompt).not.toContain(process.env.HOME ?? process.cwd());
    expect(outcome.prompt).not.toContain("git commit");
    expect(outcome.prompt).not.toContain("git add");
    expect(outcome.prompt).toContain("you cannot change any file");
    expect(outcome.prompt).toContain("Do not propose commits");
  });

  test("review-turn/1 is still accepted next to the new version", () => {
    const legacy = runPreflight();
    expect(legacy.promptId).toBe("review-turn/1");
    expect(legacy.example.schema).toBe("result/1");
    const current = runPreflightV2();
    expect(current.promptId).not.toBe(legacy.promptId);
    expect(current.prompt).not.toBe(legacy.prompt);
  });

  test("the canonical package is validated before the prompt is rendered", () => {
    const broken = { ...canonicalContext(), schema: "context/2" };
    expect(errorCode(() => runPreflightV2({ contextText: JSON.stringify(broken) }))).toBe(
      "context",
    );
    const absolute = canonicalContext();
    absolute.files = [
      { ...(absolute.files as Array<Record<string, unknown>>)[0], path: "/etc/passwd" },
    ];
    expect(errorCode(() => runPreflightV2({ contextText: JSON.stringify(absolute) }))).toBe(
      "context",
    );
    expect(errorCode(() => runPreflightV2({ contextText: "{ not json" }))).toBe("context");
    expect(() => parseContextPackage(canonicalContext())).not.toThrow();
  });

  test("a finding outside the context package is refused", () => {
    const outsidePath = canonicalResult();
    outsidePath.findings = [{ path: "src/other.ts", line: 1, severity: "blocking", message: "x" }];
    expect(errorCode(() => runPreflightV2({ exampleText: JSON.stringify(outsidePath) }))).toBe(
      "context",
    );

    const outsideLine = canonicalResult();
    outsideLine.findings = [
      { path: "patrol-note.md", line: 99, severity: "blocking", message: "x" },
    ];
    expect(errorCode(() => runPreflightV2({ exampleText: JSON.stringify(outsideLine) }))).toBe(
      "context",
    );
  });

  test("a finding without a location is refused by the real parser", () => {
    const withoutPath = canonicalResult();
    withoutPath.findings = [{ line: 1, severity: "blocking", message: "x" }];
    expect(errorCode(() => runPreflightV2({ exampleText: JSON.stringify(withoutPath) }))).toBe(
      "schema",
    );

    const blockingWithoutLine = canonicalResult();
    blockingWithoutLine.findings = [
      { path: "patrol-note.md", line: null, severity: "blocking", message: "x" },
    ];
    expect(
      errorCode(() => runPreflightV2({ exampleText: JSON.stringify(blockingWithoutLine) })),
    ).toBe("schema");
  });

  test("a placeholder in the prompt, the example or the package is refused", () => {
    const template = loadReviewPromptV2Template();
    expect(
      errorCode(() =>
        runPreflightV2({ promptTemplate: template.replace("{{CARD_BRIEF}}", "{{LEFTOVER}}") }),
      ),
    ).toBe("prompt");

    const exampleWithPlaceholder = `${JSON.stringify(canonicalResult())}\n{{LEFTOVER}}`;
    expect(errorCode(() => runPreflightV2({ exampleText: exampleWithPlaceholder }))).toBe(
      "placeholder",
    );

    const contextWithPlaceholder = `${loadCanonicalContextText()}\n{{LEFTOVER}}`;
    expect(errorCode(() => runPreflightV2({ contextText: contextWithPlaceholder }))).toBe(
      "placeholder",
    );

    const briefWithPlaceholder = "Add a note {{LEFTOVER}}.";
    expect(errorCode(() => runPreflightV2({ brief: briefWithPlaceholder }))).toBe("placeholder");
  });

  test("a category outside the allowed list is refused", () => {
    const wrongCategory = canonicalResult();
    wrongCategory.category = "approve";
    expect(errorCode(() => runPreflightV2({ exampleText: JSON.stringify(wrongCategory) }))).toBe(
      "category",
    );
  });

  test("an invalid byte budget is refused with the limit code", () => {
    const fixture = canonicalContext();
    const invalid = { ...fixture, maxBytes: 0 };
    expect(errorCode(() => runPreflightV2({ contextText: JSON.stringify(invalid) }))).toBe("limit");
    expect(
      errorCode(() =>
        runPreflightV2({ contextText: JSON.stringify({ ...fixture, maxFileBytes: -1 }) }),
      ),
    ).toBe("limit");
    expect(readFileSync(CANONICAL_CONTEXT_FILE, "utf8")).toContain('"maxBytes"');
  });
});
