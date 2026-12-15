import { HarnessError } from "./errors.ts";
import type {
  ExternalExecutorTransport,
  ExternalTransportContext,
  ExternalTransportRequest,
  ExternalTransportResponse,
} from "./executor.ts";

export const EXTERNAL_CREDENTIAL_ENV = "PATROL_EXTERNAL_API_KEY";
export const EXTERNAL_CALL_LIMIT = 1;

export interface LoopbackHttpTransportOptions {
  url: string;
  credential: string;
}

/** Validate that a URL targets only loopback and cannot carry a credential in userinfo or query. */
export function parseLoopbackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HarnessError("url", "external URL must be a loopback HTTP URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HarnessError("url", "external URL must be a loopback HTTP URL");
  }
  const host = url.hostname;
  if (host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
    throw new HarnessError("url", "external URL must target 127.0.0.1 or ::1");
  }
  if (url.username !== "" || url.password !== "") {
    throw new HarnessError("url", "external URL must not contain credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new HarnessError("url", "external URL must not contain a query or fragment");
  }
  return url;
}

/**
 * In-process HTTP transport for an external executor. The controller owns the credential in memory only:
 * it is sent in the Authorization header, never in the URL, request body, error text or logs. A transport
 * instance accepts exactly one POST (the approved call budget for one run); a second attempt is refused
 * with the `limit` code before touching the network. Only loopback URLs are accepted and redirects are
 * refused before following them.
 */
export class LoopbackHttpTransport implements ExternalExecutorTransport {
  readonly name = "loopback-http";
  readonly #url: URL;
  readonly #credential: string;
  #calls = 0;

  constructor(options: LoopbackHttpTransportOptions) {
    this.#url = parseLoopbackUrl(options.url);
    if (typeof options.credential !== "string" || options.credential.length === 0) {
      throw new HarnessError("executor", "external credential is missing");
    }
    this.#credential = options.credential;
  }

  async send(
    request: ExternalTransportRequest,
    context: ExternalTransportContext,
  ): Promise<ExternalTransportResponse> {
    if (this.#calls >= EXTERNAL_CALL_LIMIT) {
      throw new HarnessError("limit", "external executor call limit reached for this run");
    }
    this.#calls += 1;
    if (context.signal.aborted) {
      throw new HarnessError("executor", "external turn timed out");
    }
    let response: Response;
    try {
      response = await fetch(this.#url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.#credential}`,
        },
        body: JSON.stringify({
          prompt: request.prompt,
          task: request.task,
          workspace: request.workspace,
        }),
        signal: context.signal,
        redirect: "error",
      });
    } catch {
      throw new HarnessError("executor", "external transport failed");
    }
    if (!response.ok) {
      throw new HarnessError("executor", "external transport returned an error");
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new HarnessError("executor", "external response could not be read");
    }
    if (text.includes(this.#credential)) {
      throw new HarnessError("executor", "external response rejected");
    }
    let result: unknown;
    try {
      result = JSON.parse(text);
    } catch {
      throw new HarnessError("executor", "external response is not valid JSON");
    }
    return { result };
  }
}
