export const RESULT_SCHEMA = "result/1";
export const ALLOWED_CATEGORIES = ["review"] as const;

export type ResultCategory = (typeof ALLOWED_CATEGORIES)[number];
export type ResultErrorCode = "identity" | "schema" | "score" | "category";

export class ResultError extends Error {
  readonly code: ResultErrorCode;

  constructor(code: ResultErrorCode, message: string) {
    super(message);
    this.name = "ResultError";
    this.code = code;
  }
}

export interface TaskIdentity {
  id: string;
  base: string;
  candidate: string;
}

export interface Finding {
  path: string;
  line: number | null;
  severity: "blocking" | "non-blocking";
  message: string;
}

export interface ParsedResult {
  schema: typeof RESULT_SCHEMA;
  task: TaskIdentity;
  candidate: string;
  category: ResultCategory;
  score: number;
  findings: Finding[];
}

const BASE_PATTERN = /^[0-9a-f]{40}$/;
const RESULT_KEYS = ["schema", "task", "candidate", "category", "score", "findings"] as const;
const TASK_KEYS = ["id", "base", "candidate"] as const;
const FINDING_KEYS = ["path", "line", "severity", "message"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function parseFinding(value: unknown): Finding {
  if (!isRecord(value) || !hasExactKeys(value, FINDING_KEYS)) {
    throw new ResultError("schema", "finding must have path, line, severity and message");
  }
  if (!isNonEmptyString(value.path))
    throw new ResultError("schema", "finding path must be a string");
  if (value.severity !== "blocking" && value.severity !== "non-blocking") {
    throw new ResultError("schema", "finding severity must be blocking or non-blocking");
  }
  if (!isNonEmptyString(value.message)) {
    throw new ResultError("schema", "finding message must be a string");
  }
  const line = value.line;
  if (line !== null && (typeof line !== "number" || !Number.isInteger(line) || line < 1)) {
    throw new ResultError("schema", "finding line must be a positive integer or null");
  }
  if (value.severity === "blocking" && line === null) {
    throw new ResultError("schema", "blocking finding requires a line");
  }
  return {
    path: value.path,
    line: line === null ? null : (line as number),
    severity: value.severity,
    message: value.message,
  };
}

export function parseResult(expected: TaskIdentity, raw: unknown): ParsedResult {
  if (!isRecord(raw)) throw new ResultError("schema", "result must be a JSON object");
  if (raw.schema !== RESULT_SCHEMA) throw new ResultError("schema", "schema must be result/1");
  if (!hasExactKeys(raw, RESULT_KEYS)) {
    throw new ResultError("schema", "result has missing or unexpected fields");
  }
  if (!isRecord(raw.task) || !hasExactKeys(raw.task, TASK_KEYS)) {
    throw new ResultError("schema", "task must have id, base and candidate");
  }
  if (!isNonEmptyString(raw.task.id) || !isNonEmptyString(raw.task.candidate)) {
    throw new ResultError("schema", "task id and candidate must be strings");
  }
  if (typeof raw.task.base !== "string" || !BASE_PATTERN.test(raw.task.base)) {
    throw new ResultError("schema", "task base must be a 40-character commit SHA");
  }
  if (!isNonEmptyString(raw.candidate)) {
    throw new ResultError("schema", "candidate must be a string");
  }
  if (typeof raw.category !== "string") {
    throw new ResultError("schema", "category must be a string");
  }
  if (!Array.isArray(raw.findings)) {
    throw new ResultError("schema", "findings must be an array");
  }
  const findings = raw.findings.map((finding) => parseFinding(finding));

  const task: TaskIdentity = {
    id: raw.task.id,
    base: raw.task.base,
    candidate: raw.task.candidate,
  };
  if (
    task.id !== expected.id ||
    task.base !== expected.base ||
    task.candidate !== expected.candidate ||
    raw.candidate !== expected.candidate
  ) {
    throw new ResultError("identity", "result identity does not match the task");
  }
  if (!ALLOWED_CATEGORIES.includes(raw.category as ResultCategory)) {
    throw new ResultError("category", "category is not allowed");
  }
  const score = raw.score;
  if (
    typeof score !== "number" ||
    !Number.isInteger(score) ||
    score < 0 ||
    score > 5 ||
    (score <= 2 && findings.length === 0)
  ) {
    throw new ResultError("score", "score is invalid for the findings");
  }
  return {
    schema: RESULT_SCHEMA,
    task,
    candidate: raw.candidate,
    category: raw.category as ResultCategory,
    score,
    findings,
  };
}
