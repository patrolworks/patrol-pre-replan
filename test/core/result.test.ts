import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CardError, isAllowedPath, parseCard } from "../../packages/core/src/card.ts";
import { parseResult, ResultError, type TaskIdentity } from "../../packages/core/src/result.ts";

const base = "a".repeat(40);
const task: TaskIdentity = { id: "task-1", base, candidate: "fake-1" };
const valid = {
  schema: "result/1",
  task: { ...task },
  candidate: "fake-1",
  category: "review",
  score: 4,
  findings: [
    {
      path: "patrol-note.md",
      line: 1,
      severity: "non-blocking",
      message: "A deterministic note.",
    },
  ],
};

function mutable(): Record<string, unknown> {
  return structuredClone(valid) as unknown as Record<string, unknown>;
}

function codeOf(raw: unknown): string {
  try {
    parseResult(task, raw);
  } catch (error) {
    if (error instanceof ResultError) return error.code;
    throw error;
  }
  return "none";
}

describe("result/1 parser", () => {
  test("accepts a valid result", () => {
    const parsed = parseResult(task, valid);
    expect(parsed.schema).toBe("result/1");
    expect(parsed.candidate).toBe("fake-1");
    expect(parsed.category).toBe("review");
    expect(parsed.score).toBe(4);
    expect(parsed.findings).toHaveLength(1);
  });

  test("rejects identity mismatches", () => {
    const wrongCandidate = mutable();
    wrongCandidate.candidate = "fake-2";
    expect(codeOf(wrongCandidate)).toBe("identity");

    const wrongTaskId = mutable();
    (wrongTaskId.task as Record<string, unknown>).id = "task-2";
    expect(codeOf(wrongTaskId)).toBe("identity");

    const wrongTaskBase = mutable();
    (wrongTaskBase.task as Record<string, unknown>).base = "b".repeat(40);
    expect(codeOf(wrongTaskBase)).toBe("identity");

    const wrongTaskCandidate = mutable();
    (wrongTaskCandidate.task as Record<string, unknown>).candidate = "fake-2";
    expect(codeOf(wrongTaskCandidate)).toBe("identity");
  });

  test("rejects schema violations", () => {
    expect(codeOf(null)).toBe("schema");
    expect(codeOf([])).toBe("schema");
    expect(codeOf({ ...mutable(), schema: "result/2" })).toBe("schema");
    const missing = mutable();
    delete missing.score;
    expect(codeOf(missing)).toBe("schema");
    expect(codeOf({ ...mutable(), extra: true })).toBe("schema");
    expect(codeOf({ ...mutable(), findings: "none" })).toBe("schema");
    expect(codeOf({ ...mutable(), findings: [{ path: "a.txt" }] })).toBe("schema");
    const blockingWithoutLine = mutable();
    blockingWithoutLine.findings = [
      {
        path: "patrol-note.md",
        line: null,
        severity: "blocking",
        message: "Needs a line.",
      },
    ];
    expect(codeOf(blockingWithoutLine)).toBe("schema");
    const badTaskBase = mutable();
    (badTaskBase.task as Record<string, unknown>).base = "short";
    expect(codeOf(badTaskBase)).toBe("schema");
  });

  test("rejects disallowed categories", () => {
    expect(codeOf({ ...mutable(), category: "deliver" })).toBe("category");
    expect(codeOf({ ...mutable(), category: 3 })).toBe("schema");
  });

  test("rejects invalid scores", () => {
    expect(codeOf({ ...mutable(), score: 1, findings: [] })).toBe("score");
    expect(codeOf({ ...mutable(), score: 2, findings: [] })).toBe("score");
    expect(codeOf({ ...mutable(), score: 6 })).toBe("score");
    expect(codeOf({ ...mutable(), score: -1 })).toBe("score");
    expect(codeOf({ ...mutable(), score: 1.5 })).toBe("score");
    expect(codeOf({ ...mutable(), score: "4" })).toBe("score");
    expect(codeOf({ ...mutable(), score: 3, findings: [] })).toBe("none");
  });

  test("ships a JSON schema next to the parser", () => {
    const schemaPath = join(import.meta.dir, "../../packages/core/src/result.schema.json");
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      $id: string;
      additionalProperties: boolean;
      properties: {
        schema: { const: string };
        category: { enum: string[] };
        score: { minimum: number; maximum: number };
      };
    };
    expect(schema.$id).toBe("result/1");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.schema.const).toBe("result/1");
    expect(schema.properties.category.enum).toEqual(["review"]);
    expect(schema.properties.score.minimum).toBe(0);
    expect(schema.properties.score.maximum).toBe(5);
  });
});

describe("card parser", () => {
  const markdown = [
    "---",
    `base: ${base}`,
    "allow:",
    "  - patrol-note.md",
    "  - src/",
    "---",
    "Add a deterministic note.",
    "",
  ].join("\n");

  test("parses front matter and the brief", () => {
    const card = parseCard(markdown);
    expect(card.base).toBe(base);
    expect(card.allow).toEqual(["patrol-note.md", "src/"]);
    expect(card.brief).toBe("Add a deterministic note.");
    expect(isAllowedPath("patrol-note.md", card.allow)).toBe(true);
    expect(isAllowedPath("src/hello.ts", card.allow)).toBe(true);
    expect(isAllowedPath("outside.txt", card.allow)).toBe(false);
    expect(isAllowedPath("src-other/hello.ts", card.allow)).toBe(false);
  });

  test("accepts an inline allowlist", () => {
    const card = parseCard(`---\nbase: ${base}\nallow: [patrol-note.md, src/]\n---\nBrief.\n`);
    expect(card.allow).toEqual(["patrol-note.md", "src/"]);
  });

  test("rejects malformed cards", () => {
    const errors: string[] = [];
    const cases = [
      "no front matter",
      `---\nbase: short\nallow:\n  - patrol-note.md\n---\nBrief.\n`,
      `---\nbase: ${base}\nallow:\n---\nBrief.\n`,
      `---\nbase: ${base}\nallow:\n  - ../escape.txt\n---\nBrief.\n`,
      `---\nbase: ${base}\nallow:\n  - /absolute.txt\n---\nBrief.\n`,
      `---\nbase: ${base}\nallow:\n  - patrol-note.md\nunknown: value\n---\nBrief.\n`,
      `---\nbase: ${base}\nallow:\n  - patrol-note.md\n---\n`,
    ];
    for (const candidate of cases) {
      try {
        parseCard(candidate);
        errors.push("accepted");
      } catch (error) {
        if (!(error instanceof CardError)) throw error;
        errors.push(error.code);
      }
    }
    expect(errors).toEqual(Array.from({ length: cases.length }, () => "card"));
  });
});
