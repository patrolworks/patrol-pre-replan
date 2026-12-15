import { expect, test } from "bun:test";
import { parseResult } from "../../packages/core/src/result.ts";
import { HarnessError } from "../../packages/harness/src/errors.ts";
import { ExternalExecutorAdapter } from "../../packages/harness/src/executor.ts";
import {
  EXTERNAL_CALL_LIMIT,
  LoopbackHttpTransport,
  parseLoopbackUrl,
} from "../../packages/harness/src/http-transport.ts";
import {
  PREFLIGHT_ALLOW,
  PREFLIGHT_BRIEF,
  PREFLIGHT_TASK,
} from "../../packages/harness/src/prompt.ts";

interface StubRequest {
  method: string;
  url: string;
  authorization: string | null;
  body: string;
}

function validResult() {
  return {
    schema: "result/1",
    task: { ...PREFLIGHT_TASK },
    candidate: PREFLIGHT_TASK.candidate,
    category: "review",
    score: 4,
    findings: [
      {
        path: "patrol-note.md",
        line: 1,
        severity: "non-blocking",
        message: "The note is accurate.",
      },
    ],
  };
}

function startStub(): {
  requests: StubRequest[];
  url: string;
  stop: () => void;
} {
  const requests: StubRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.get("authorization"),
        body,
      });
      return new Response(JSON.stringify(validResult()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return {
    requests,
    url: `http://127.0.0.1:${server.port}/v1/review`,
    stop: () => server.stop(true),
  };
}

test("parseLoopbackUrl accepts only loopback URLs without credentials or query", () => {
  expect(parseLoopbackUrl("http://127.0.0.1:8080/v1/review").hostname).toBe("127.0.0.1");
  expect(parseLoopbackUrl("http://[::1]:8080/v1/review").hostname).toBe("[::1]");
  const rejected = [
    "http://localhost:8080/v1/review",
    "http://192.0.2.1:8080/v1/review",
    "https://example.com/v1/review",
    "ftp://127.0.0.1/v1/review",
    "not a url",
    "http://user:secret@127.0.0.1:8080/v1/review",
    "http://127.0.0.1:8080/v1/review?key=secret",
    "http://127.0.0.1:8080/v1/review#fragment",
  ];
  for (const raw of rejected) {
    let error: unknown = null;
    try {
      parseLoopbackUrl(raw);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HarnessError);
    expect((error as HarnessError).code).toBe("url");
    expect((error as Error).message).not.toContain("secret");
    expect((error as Error).message).not.toContain(raw);
  }
});

test("second POST on the same run/transport is refused with limit before touching the server", async () => {
  const stub = startStub();
  const secret = "synthetic-header-value";
  try {
    const transport = new LoopbackHttpTransport({ url: stub.url, credential: secret });
    const adapter = new ExternalExecutorAdapter(transport, { timeoutMs: 2000 });
    const input = {
      workspace: "fixture-workspace",
      task: PREFLIGHT_TASK,
      brief: PREFLIGHT_BRIEF,
      allow: PREFLIGHT_ALLOW,
    };
    const first = await adapter.execute(input);
    expect(parseResult(PREFLIGHT_TASK, first.result).category).toBe("review");
    expect(stub.requests).toHaveLength(EXTERNAL_CALL_LIMIT);
    expect(stub.requests[0]?.authorization).toBe(`Bearer ${secret}`);
    expect(stub.requests[0]?.body).not.toContain(secret);
    expect(stub.requests[0]?.url).not.toContain(secret);

    let error: unknown = null;
    try {
      await adapter.execute(input);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HarnessError);
    expect((error as HarnessError).code).toBe("limit");
    expect((error as Error).message).toContain("call limit");
    expect(stub.requests).toHaveLength(1);
  } finally {
    stub.stop();
  }
});
