import { type ParsedResult, parseResult, type TaskIdentity } from "../../core/src/result.ts";
import {
  assertFindingsWithinContext,
  type ContextPackage,
  formatContextPackage,
  parseContextPackage,
} from "./context.ts";
import { HarnessError } from "./errors.ts";
import {
  assertNoPlaceholders,
  loadCanonicalContextText,
  loadCanonicalResultText,
  loadCanonicalResultV2Text,
  loadReviewPromptTemplate,
  loadReviewPromptV2Template,
  PREFLIGHT_ALLOW,
  PREFLIGHT_BRIEF,
  PREFLIGHT_TASK,
  REVIEW_PROMPT_ID,
  REVIEW_PROMPT_V2_ID,
  renderPromptTemplate,
  renderPromptTemplateV2,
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

export interface PreflightV2Options extends PreflightOptions {
  contextText?: string;
}

export interface PreflightV2Outcome {
  promptId: string;
  prompt: string;
  example: ParsedResult;
  context: ContextPackage;
}

/**
 * Offline preflight for `review-turn/2`: the canonical context package is validated, the canonical result is
 * parsed by the real `result/1` parser, every finding must point inside that package, and only then is the prompt
 * rendered. No repository, network or credential is involved.
 */
export function runPreflightV2(options: PreflightV2Options = {}): PreflightV2Outcome {
  const task = options.task ?? PREFLIGHT_TASK;
  const brief = options.brief ?? PREFLIGHT_BRIEF;
  const allow = options.allow ?? PREFLIGHT_ALLOW;
  const template = options.promptTemplate ?? loadReviewPromptV2Template();
  const exampleText = options.exampleText ?? loadCanonicalResultV2Text();
  const contextText = options.contextText ?? loadCanonicalContextText();
  assertNoPlaceholders(exampleText, "example");
  assertNoPlaceholders(contextText, "example");
  let rawExample: unknown;
  try {
    rawExample = JSON.parse(exampleText);
  } catch {
    throw new HarnessError("example", "canonical result example is not valid JSON");
  }
  let rawContext: unknown;
  try {
    rawContext = JSON.parse(contextText);
  } catch {
    throw new HarnessError("context", "context package is not valid JSON");
  }
  const example = parseResult(task, rawExample);
  const context = parseContextPackage(rawContext);
  assertFindingsWithinContext(example.findings, context);
  const prompt = renderPromptTemplateV2(
    template,
    { task, brief, allow, contextPackage: formatContextPackage(context) },
    exampleText,
  );
  return { promptId: REVIEW_PROMPT_V2_ID, prompt, example, context };
}
