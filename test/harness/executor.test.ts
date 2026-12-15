import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { parseResult } from "../../packages/core/src/result.ts";
import { HarnessError } from "../../packages/harness/src/errors.ts";
import {
  CI_EXECUTORS,
  DEFAULT_EXECUTOR,
  DEFAULT_EXTERNAL_TIMEOUT_MS,
  ExternalExecutorAdapter,
  type ExternalExecutorTransport,
  resolveExecutorKind,
  StubExternalTransport,
} from "../../packages/harness/src/executor.ts";
import {
  loadCanonicalResultText,
  PREFLIGHT_ALLOW,
  PREFLIGHT_BRIEF,
  PREFLIGHT_TASK,
} from "../../packages/harness/src/prompt.ts";

const PLACEHOLDER_PATTERN = /\{\{[^{}]*\}\}/;

function input(): {
  workspace: string;
  task: typeof PREFLIGHT_TASK;
  brief: string;
  allow: readonly string[];
} {
  return {
    workspace: "fixture-workspace",
    task: PREFLIGHT_TASK,
    brief: PREFLIGHT_BRIEF,
    allow: PREFLIGHT_ALLOW,
  };
}

async function asyncError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
}

test("fake is the default and the only executor enabled for CI", () => {
  expect(DEFAULT_EXECUTOR).toBe("fake");
  expect(CI_EXECUTORS).toEqual(["fake"]);
  expect(CI_EXECUTORS).not.toContain("external");
  expect(resolveExecutorKind()).toBe("fake");
  expect(resolveExecutorKind("fake")).toBe("fake");
  expect(resolveExecutorKind("external")).toBe("external");
  let error: unknown = null;
  try {
    resolveExecutorKind("unknown");
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(HarnessError);
  expect((error as HarnessError).code).toBe("executor");
});

test("external adapter renders the real prompt and returns the stub transport result/1 payload", async () => {
  const canonical = JSON.parse(loadCanonicalResultText()) as unknown;
  const transport = new StubExternalTransport(canonical);
  const adapter = new ExternalExecutorAdapter(transport);
  const output = await adapter.execute(input());
  expect(adapter.kind).toBe("external");
  expect(transport.name).toBe("stub");
  expect(transport.calls).toHaveLength(1);
  const call = transport.calls[0];
  expect(call).toBeDefined();
  if (call === undefined) return;
  expect(call.request.task).toEqual(PREFLIGHT_TASK);
  expect(call.request.workspace).toBe("fixture-workspace");
  expect(call.request.prompt).toContain(PREFLIGHT_TASK.id);
  expect(call.request.prompt).toContain(PREFLIGHT_TASK.base);
  expect(call.request.prompt).toContain(PREFLIGHT_TASK.candidate);
  expect(call.request.prompt).toContain(PREFLIGHT_BRIEF);
  expect(call.request.prompt).toContain(`- ${PREFLIGHT_ALLOW[0]}`);
  expect(call.request.prompt).toContain("result/1");
  expect(call.request.prompt).not.toMatch(PLACEHOLDER_PATTERN);
  expect(call.context.timeoutMs).toBe(DEFAULT_EXTERNAL_TIMEOUT_MS);
  expect(call.context.signal.aborted).toBe(false);
  const parsed = parseResult(PREFLIGHT_TASK, output.result);
  expect(parsed.schema).toBe("result/1");
  expect(parsed.category).toBe("review");
  expect(parsed.findings[0]?.path).toBe("patrol-note.md");
});

test("external adapter aborts and rejects when the transport exceeds the deadline", async () => {
  let signal: AbortSignal | undefined;
  let observedAbort = false;
  const hanging: ExternalExecutorTransport = {
    name: "hanging-stub",
    send(_request, context) {
      signal = context.signal;
      context.signal.addEventListener("abort", () => {
        observedAbort = true;
      });
      return new Promise<never>(() => undefined);
    },
  };
  const adapter = new ExternalExecutorAdapter(hanging, { timeoutMs: 20 });
  const error = await asyncError(adapter.execute(input()));
  expect(error).toBeInstanceOf(HarnessError);
  expect((error as HarnessError).code).toBe("executor");
  expect((error as Error).message).toContain("timed out");
  expect(observedAbort).toBe(true);
  expect(signal?.aborted).toBe(true);
});

test("external adapter does not echo a transport error message containing a synthetic secret", async () => {
  const secret = `ghp_${randomBytes(18).toString("hex")}`;
  const failing: ExternalExecutorTransport = {
    name: "failing-stub",
    async send() {
      throw new Error(`transport refused with ${secret}`);
    },
  };
  const adapter = new ExternalExecutorAdapter(failing, { timeoutMs: 1000 });
  const error = await asyncError(adapter.execute(input()));
  expect(error).toBeInstanceOf(HarnessError);
  expect((error as HarnessError).code).toBe("executor");
  expect((error as Error).message).not.toContain(secret);
});

test("external adapter refuses to start the transport when the controller signal is already aborted", async () => {
  const canonical = JSON.parse(loadCanonicalResultText()) as unknown;
  const transport = new StubExternalTransport(canonical);
  const adapter = new ExternalExecutorAdapter(transport, { timeoutMs: 1000 });
  const controller = new AbortController();
  controller.abort();
  const error = await asyncError(adapter.execute({ ...input(), signal: controller.signal }));
  expect(error).toBeInstanceOf(HarnessError);
  expect((error as HarnessError).code).toBe("executor");
  expect((error as Error).message).toContain("cancelled");
  expect(transport.calls).toHaveLength(0);
});

test("external adapter aborts the in-flight transport when the controller signal aborts", async () => {
  let started: (() => void) | undefined;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let transportSignal: AbortSignal | undefined;
  let observedAbort = false;
  const hanging: ExternalExecutorTransport = {
    name: "cancellable-hanging-stub",
    send(_request, context) {
      transportSignal = context.signal;
      context.signal.addEventListener("abort", () => {
        observedAbort = true;
      });
      started?.();
      return new Promise<never>(() => undefined);
    },
  };
  const adapter = new ExternalExecutorAdapter(hanging, { timeoutMs: 5000 });
  const controller = new AbortController();
  const running = asyncError(adapter.execute({ ...input(), signal: controller.signal }));
  await startedPromise;
  controller.abort();
  const error = await running;
  expect(error).toBeInstanceOf(HarnessError);
  expect((error as HarnessError).code).toBe("executor");
  expect((error as Error).message).toContain("cancelled");
  expect(observedAbort).toBe(true);
  expect(transportSignal?.aborted).toBe(true);
});
