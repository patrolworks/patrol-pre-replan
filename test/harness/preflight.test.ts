import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { parseResult, ResultError } from "../../packages/core/src/result.ts";
import { HarnessError } from "../../packages/harness/src/errors.ts";
import { runPreflight } from "../../packages/harness/src/preflight.ts";
import {
  CANONICAL_RESULT_FILE,
  loadCanonicalResultText,
  loadReviewPromptTemplate,
  PREFLIGHT_ALLOW,
  PREFLIGHT_BRIEF,
  PREFLIGHT_TASK,
  REVIEW_PROMPT_FILE,
  REVIEW_PROMPT_ID,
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

function canonical(): MutableResult {
  return JSON.parse(loadCanonicalResultText()) as MutableResult;
}

function textOf(value: unknown): string {
  return JSON.stringify(value, null, 2);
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

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

describe("offline harness preflight", () => {
  test("real prompt and canonical example pass through the real result/1 parser", () => {
    expect(existsSync(REVIEW_PROMPT_FILE)).toBe(true);
    expect(existsSync(CANONICAL_RESULT_FILE)).toBe(true);
    const outcome = runPreflight();
    expect(outcome.promptId).toBe(REVIEW_PROMPT_ID);
    expect(outcome.example.schema).toBe("result/1");
    expect(outcome.example.task).toEqual(PREFLIGHT_TASK);
    expect(outcome.example.category).toBe("review");
    expect(outcome.example.findings.length).toBeGreaterThan(0);
    for (const finding of outcome.example.findings) {
      expect(typeof finding.path).toBe("string");
      expect(finding.path.length).toBeGreaterThan(0);
      expect(typeof finding.line).toBe("number");
      expect(finding.line as number).toBeGreaterThan(0);
      expect(finding.message.length).toBeGreaterThan(0);
      expect(["blocking", "non-blocking"]).toContain(finding.severity);
    }
    expect(outcome.prompt).toContain(PREFLIGHT_TASK.id);
    expect(outcome.prompt).toContain(PREFLIGHT_TASK.base);
    expect(outcome.prompt).toContain(PREFLIGHT_TASK.candidate);
    expect(outcome.prompt).toContain(PREFLIGHT_BRIEF);
    expect(outcome.prompt).toContain(`- ${PREFLIGHT_ALLOW[0]}`);
    expect(outcome.prompt).toContain("Instruction precedence");
    expect(outcome.prompt).toContain("review-turn/1");
    expect(outcome.prompt).toContain(loadCanonicalResultText().trim());
    expect(outcome.prompt).toContain(canonical().findings[0]?.path as string);
    expect(outcome.prompt).not.toMatch(PLACEHOLDER_PATTERN);
    expect(parseResult(PREFLIGHT_TASK, outcome.example).findings).toHaveLength(
      outcome.example.findings.length,
    );
  });

  test("rejects a finding without a location", () => {
    const missingPath = canonical();
    delete missingPath.findings[0]?.path;
    expect(errorCode(() => runPreflight({ exampleText: textOf(missingPath) }))).toBe("schema");

    const missingLine = canonical();
    delete missingLine.findings[0]?.line;
    expect(errorCode(() => runPreflight({ exampleText: textOf(missingLine) }))).toBe("schema");

    const emptyPath = canonical();
    if (emptyPath.findings[0] !== undefined) emptyPath.findings[0].path = "";
    expect(errorCode(() => runPreflight({ exampleText: textOf(emptyPath) }))).toBe("schema");

    const blockingWithoutLine = canonical();
    blockingWithoutLine.findings = [
      {
        path: "patrol-note.md",
        line: null,
        severity: "blocking",
        message: "Needs a location.",
      },
    ];
    expect(errorCode(() => runPreflight({ exampleText: textOf(blockingWithoutLine) }))).toBe(
      "schema",
    );
  });

  test("rejects placeholders left in the prompt or canonical example", () => {
    const promptTemplate = `${loadReviewPromptTemplate()}\n{{EXTRA_SLOT}}\n`;
    const promptError = captureError(() => runPreflight({ promptTemplate }));
    expect(promptError).toBeInstanceOf(HarnessError);
    expect((promptError as HarnessError).code).toBe("placeholder");
    expect((promptError as HarnessError).message).toContain("prompt");

    const missingSlot = loadReviewPromptTemplate().replaceAll("{{TASK_ID}}", "");
    const missingError = captureError(() => runPreflight({ promptTemplate: missingSlot }));
    expect(missingError).toBeInstanceOf(HarnessError);
    expect((missingError as HarnessError).code).toBe("prompt");

    const example = canonical();
    if (example.findings[0] !== undefined) example.findings[0].message = "{{FINDING_MESSAGE}}";
    const exampleError = captureError(() => runPreflight({ exampleText: textOf(example) }));
    expect(exampleError).toBeInstanceOf(HarnessError);
    expect((exampleError as HarnessError).code).toBe("placeholder");
    expect((exampleError as HarnessError).message).toContain("example");
  });

  test("rejects a category outside the allowed list", () => {
    const result = canonical();
    result.category = "deliver";
    expect(errorCode(() => runPreflight({ exampleText: textOf(result) }))).toBe("category");
  });

  test("rejected example inputs do not echo a synthetic secret", () => {
    const secret = `ghp_${randomBytes(18).toString("hex")}`;

    const wrongCandidate = canonical();
    wrongCandidate.candidate = secret;
    const identityError = captureError(() => runPreflight({ exampleText: textOf(wrongCandidate) }));
    expect(identityError).toBeInstanceOf(ResultError);
    expect((identityError as ResultError).code).toBe("identity");
    expect(String((identityError as Error).message)).not.toContain(secret);

    const placeholder = canonical();
    if (placeholder.findings[0] !== undefined) {
      placeholder.findings[0].message = `{{${secret}}}`;
    }
    const placeholderError = captureError(() => runPreflight({ exampleText: textOf(placeholder) }));
    expect(placeholderError).toBeInstanceOf(HarnessError);
    expect((placeholderError as HarnessError).code).toBe("placeholder");
    expect(String((placeholderError as Error).message)).not.toContain(secret);
  });
});
