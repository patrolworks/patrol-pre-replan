import { type ParsedResult, parseResult, type TaskIdentity } from "../../core/src/result.ts";
import { HarnessError } from "./errors.ts";
import {
  assertNoPlaceholders,
  loadCanonicalResultText,
  loadReviewPromptTemplate,
  PREFLIGHT_ALLOW,
  PREFLIGHT_BRIEF,
  PREFLIGHT_TASK,
  REVIEW_PROMPT_ID,
  renderPromptTemplate,
} from "./prompt.ts";

export interface PreflightOptions {
  promptTemplate?: string;
  exampleText?: string;
  task?: TaskIdentity;
  brief?: string;
  allow?: readonly string[];
}

export interface PreflightOutcome {
  promptId: string;
  prompt: string;
  example: ParsedResult;
}

/**
 * Offline preflight for the first real harness: render the canonical review prompt with the real task
 * inputs and pass the canonical result example through the real result/1 parser.
 */
export function runPreflight(options: PreflightOptions = {}): PreflightOutcome {
  const task = options.task ?? PREFLIGHT_TASK;
  const brief = options.brief ?? PREFLIGHT_BRIEF;
  const allow = options.allow ?? PREFLIGHT_ALLOW;
  const template = options.promptTemplate ?? loadReviewPromptTemplate();
  const exampleText = options.exampleText ?? loadCanonicalResultText();
  assertNoPlaceholders(exampleText, "example");
  let raw: unknown;
  try {
    raw = JSON.parse(exampleText);
  } catch {
    throw new HarnessError("example", "canonical result example is not valid JSON");
  }
  const example = parseResult(task, raw);
  const prompt = renderPromptTemplate(template, { task, brief, allow }, exampleText);
  return { promptId: REVIEW_PROMPT_ID, prompt, example };
}
