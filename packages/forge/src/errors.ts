/** Stable error codes for forge operations, printed by the CLI as `error: <code>: <message>`. */
export class ForgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ForgeError";
    this.code = code;
  }
}
