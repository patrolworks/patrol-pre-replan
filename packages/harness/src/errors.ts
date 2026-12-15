export type HarnessErrorCode =
  | "prompt"
  | "placeholder"
  | "example"
  | "executor"
  | "limit"
  | "url"
  | "context";

/** Stable error codes for offline harness preflight and external executor boundary operations. */
export class HarnessError extends Error {
  readonly code: HarnessErrorCode;

  constructor(code: HarnessErrorCode, message: string) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
  }
}
