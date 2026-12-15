import type { TaskIdentity } from "../../core/src/result.ts";
import { HarnessError } from "./errors.ts";
import {
  loadCanonicalResultText,
  loadReviewPromptTemplate,
  renderPromptTemplate,
} from "./prompt.ts";

export type ExecutorKind = "fake" | "external";

/** The deterministic fake remains the default and the only executor enabled in CI. */
export const DEFAULT_EXECUTOR: ExecutorKind = "fake";
export const CI_EXECUTORS: readonly ExecutorKind[] = ["fake"];

export interface TurnExecutorInput {
  workspace: string;
  task: TaskIdentity;
  brief: string;
  allow: readonly string[];
  /** Controller cancellation signal; aborting it aborts the in-flight external call. */
  signal?: AbortSignal | undefined;
}

export interface TurnExecutorOutput {
  /** Raw candidate for result/1; the runner parses and validates it with the real parser. */
  result: unknown;
}

export interface TurnExecutor {
  readonly kind: ExecutorKind;
  execute(input: TurnExecutorInput): Promise<TurnExecutorOutput>;
}

export interface ExternalTransportRequest {
  readonly prompt: string;
  readonly task: TaskIdentity;
  readonly workspace: string;
}

export interface ExternalTransportContext {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface ExternalTransportResponse {
  readonly result: unknown;
}

/**
 * I/O boundary for an external executor. Implementations receive only the prompt, task identity and
 * workspace path; they do not own Git state, workspace cleanup, credentials or the run deadline.
 */
export interface ExternalExecutorTransport {
  readonly name: string;
  send(
    request: ExternalTransportRequest,
    context: ExternalTransportContext,
  ): Promise<ExternalTransportResponse>;
}

export interface ExternalExecutorOptions {
  timeoutMs?: number | undefined;
  promptTemplate?: string | undefined;
  exampleText?: string | undefined;
}

export const DEFAULT_EXTERNAL_TIMEOUT_MS = 120_000;

/**
 * Resolve the executor selected for a run. The fake executor is the default and the only one CI selects
 * without an explicit opt-in flag; `external` is returned only when the caller asks for it by name.
 */
export function resolveExecutorKind(requested?: string): ExecutorKind {
  const kind = requested ?? DEFAULT_EXECUTOR;
  if (kind === "fake" || kind === "external") return kind;
  throw new HarnessError("executor", "unknown executor");
}

/**
 * Deterministic in-memory transport for tests and offline demos. It records requests and returns a
 * cloned response without performing any network call.
 */
export class StubExternalTransport implements ExternalExecutorTransport {
  readonly name = "stub";
  readonly calls: Array<{ request: ExternalTransportRequest; context: ExternalTransportContext }> =
    [];
  readonly #result: unknown;

  constructor(result: unknown) {
    this.#result = result;
  }

  async send(
    request: ExternalTransportRequest,
    context: ExternalTransportContext,
  ): Promise<ExternalTransportResponse> {
    this.calls.push({ request, context });
    return { result: structuredClone(this.#result) };
  }
}

/**
 * External executor adapter: renders the real review prompt, calls the injected transport within a
 * bounded duration, and returns the raw result for the runner to parse. It never touches the workspace
 * or Git state itself.
 */
export class ExternalExecutorAdapter implements TurnExecutor {
  readonly kind = "external" as const;

  constructor(
    private readonly transport: ExternalExecutorTransport,
    private readonly options: ExternalExecutorOptions = {},
  ) {}

  async execute(input: TurnExecutorInput): Promise<TurnExecutorOutput> {
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_EXTERNAL_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new HarnessError("executor", "external timeout must be a positive number");
    }
    if (input.signal?.aborted) {
      throw new HarnessError("executor", "external turn cancelled");
    }
    const template = this.options.promptTemplate ?? loadReviewPromptTemplate();
    const exampleText = this.options.exampleText ?? loadCanonicalResultText();
    const prompt = renderPromptTemplate(
      template,
      { task: input.task, brief: input.brief, allow: input.allow },
      exampleText,
    );
    const controller = new AbortController();
    const externalSignal = input.signal;
    let cancelListener: (() => void) | undefined;
    let cancel: Promise<never> | undefined;
    if (externalSignal !== undefined) {
      cancel = new Promise<never>((_, reject) => {
        cancelListener = () => {
          controller.abort();
          reject(new HarnessError("executor", "external turn cancelled"));
        };
        externalSignal.addEventListener("abort", cancelListener, { once: true });
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new HarnessError("executor", "external turn timed out"));
      }, timeoutMs);
    });
    try {
      const racers: Array<Promise<ExternalTransportResponse>> = [
        this.transport.send(
          { prompt, task: input.task, workspace: input.workspace },
          { signal: controller.signal, timeoutMs },
        ),
        timeout,
      ];
      if (cancel !== undefined) racers.push(cancel);
      const response = await Promise.race(racers);
      if (typeof response !== "object" || response === null || !("result" in response)) {
        throw new HarnessError("executor", "external transport response is invalid");
      }
      return { result: response.result };
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      throw new HarnessError("executor", "external transport failed");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (externalSignal !== undefined && cancelListener !== undefined) {
        externalSignal.removeEventListener("abort", cancelListener);
      }
    }
  }
}
