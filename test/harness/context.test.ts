import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertFindingsWithinContext,
  buildContextPackage,
  CONTEXT_SCHEMA,
  formatContextPackage,
  parseContextPackage,
} from "../../packages/harness/src/context.ts";
import { HarnessError } from "../../packages/harness/src/errors.ts";

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function mustGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout ?? "";
}

interface Fixture {
  root: string;
  repo: string;
  base: string;
  cleanup: () => void;
}

function makeRepo(
  files: Record<string, string | Buffer>,
  symlinks: Record<string, string> = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "patrol-context-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  mustGit(repo, ["init", "-q"]);
  mustGit(repo, ["config", "user.name", "Patrol Test"]);
  mustGit(repo, ["config", "user.email", "patrol-test@example.invalid"]);
  for (const [path, content] of Object.entries(files)) {
    const target = join(repo, path);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  for (const [path, target] of Object.entries(symlinks)) {
    const link = join(repo, path);
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(target, link);
  }
  mustGit(repo, ["add", "-A"]);
  mustGit(repo, ["commit", "-q", "-m", "fixture base"]);
  const base = mustGit(repo, ["rev-parse", "HEAD"]).trim();
  return { root, repo, base, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Synthetic credential, generated per run so no tracked file ever holds a secret-shaped literal. */
function syntheticToken(): string {
  return `ghp_${randomBytes(18).toString("hex")}`;
}

function errorCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof HarnessError) return error.code;
    throw error;
  }
  return "none";
}

describe("deterministic context package", () => {
  test("the same commit produces the same package, ordered by path bytes", () => {
    const fixture = makeRepo({
      "src/b.ts": "export const b = 1;\n",
      "src/a.ts": "export const a = 1;\n",
      "README.md": "# Fixture\n",
    });
    try {
      const options = {
        repo: fixture.repo,
        base: fixture.base,
        allow: ["src/", "README.md"],
        maxBytes: 4096,
        maxFileBytes: 1024,
      };
      const first = buildContextPackage(options);
      const second = buildContextPackage(options);
      expect(first).toEqual(second);
      expect(formatContextPackage(first)).toBe(formatContextPackage(second));
      expect(first.files.map((file) => file.path)).toEqual(["README.md", "src/a.ts", "src/b.ts"]);
      expect(first.omitted).toEqual([]);
      expect(first.schema).toBe(CONTEXT_SCHEMA);
      expect(first.base).toBe(fixture.base);
      expect(formatContextPackage(first).startsWith("context/1 base ")).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test("the allowlist decides membership and paths stay repository-relative", () => {
    const fixture = makeRepo({
      "allowed/one.txt": "one\n",
      "allowed/two.txt": "two\n",
      "other/three.txt": "three\n",
    });
    try {
      const context = buildContextPackage({
        repo: fixture.repo,
        base: fixture.base,
        allow: ["allowed/"],
        maxBytes: 4096,
        maxFileBytes: 1024,
      });
      expect(context.files.map((file) => file.path)).toEqual([
        "allowed/one.txt",
        "allowed/two.txt",
      ]);
      const text = formatContextPackage(context);
      expect(text).not.toContain(fixture.repo);
      expect(text).not.toContain("other/three.txt");
      for (const file of context.files) expect(file.path.startsWith("/")).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  test("the byte budget truncates and then omits deterministically", () => {
    const fixture = makeRepo({
      "a.txt": "aaaaaaaaaa\n",
      "b.txt": "bbbbbbbbbb\n",
      "c.txt": "cccccccccc\n",
    });
    try {
      const context = buildContextPackage({
        repo: fixture.repo,
        base: fixture.base,
        allow: ["a.txt", "b.txt", "c.txt"],
        maxBytes: 15,
        maxFileBytes: 8,
      });
      expect(context.files.map((file) => file.path)).toEqual(["a.txt", "b.txt"]);
      expect(context.files[0]?.content).toBe("aaaaaaaa");
      expect(context.files[0]?.truncated).toBe(true);
      expect(context.files[0]?.totalBytes).toBe(11);
      // Seven bytes of budget are left, so the next file is cut to them instead of being dropped.
      expect(context.files[1]?.content).toBe("bbbbbbb");
      expect(context.files[1]?.truncated).toBe(true);
      expect(context.omitted).toEqual([{ path: "c.txt", reason: "budget" }]);
      expect(context.bytes).toBe(15);
      expect(context.truncated).toBe(true);
      expect(formatContextPackage(context)).toContain("truncated from 11 bytes");
    } finally {
      fixture.cleanup();
    }
  });

  test("truncation never splits a UTF-8 sequence", () => {
    const fixture = makeRepo({ "u.txt": "ação\n" });
    try {
      const context = buildContextPackage({
        repo: fixture.repo,
        base: fixture.base,
        allow: ["u.txt"],
        maxBytes: 4,
        maxFileBytes: 4,
      });
      const content = context.files[0]?.content ?? "";
      expect(content).toBe("aç");
      expect(Buffer.from(content, "utf8").toString("utf8")).toBe(content);
    } finally {
      fixture.cleanup();
    }
  });

  test("binaries, symlinks and the Git directory stay out of the package", () => {
    const fixture = makeRepo(
      {
        "ok.txt": "ok\n",
        "blob.bin": Buffer.from([0x00, 0x01, 0x02, 0x03]),
      },
      { "link.txt": "ok.txt" },
    );
    try {
      const context = buildContextPackage({
        repo: fixture.repo,
        base: fixture.base,
        allow: [".git/", "blob.bin", "link.txt", "ok.txt"],
        maxBytes: 4096,
        maxFileBytes: 1024,
      });
      expect(context.files.map((file) => file.path)).toEqual(["ok.txt"]);
      expect(context.omitted).toEqual([
        { path: "blob.bin", reason: "binary" },
        { path: "link.txt", reason: "symlink" },
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  test("a secret inside the allowlist is omitted and marked", () => {
    const token = syntheticToken();
    const fixture = makeRepo({
      "config.env": `GITHUB_TOKEN=${token}\n`,
      "notes.md": "ordinary notes\n",
    });
    try {
      const context = buildContextPackage({
        repo: fixture.repo,
        base: fixture.base,
        allow: ["config.env", "notes.md"],
        maxBytes: 4096,
        maxFileBytes: 1024,
      });
      expect(context.files.map((file) => file.path)).toEqual(["notes.md"]);
      expect(context.omitted).toEqual([{ path: "config.env", reason: "secret" }]);
      expect(JSON.stringify(context)).not.toContain(token);
      expect(formatContextPackage(context)).not.toContain(token);
    } finally {
      fixture.cleanup();
    }
  });

  test("a secret outside the allowlist never reaches the package or the text", () => {
    const secret = syntheticToken();
    const fixture = makeRepo({
      "notes.md": "ordinary notes\n",
      "private/credentials.env": `GITHUB_TOKEN=${secret}\n`,
    });
    try {
      const context = buildContextPackage({
        repo: fixture.repo,
        base: fixture.base,
        allow: ["notes.md"],
        maxBytes: 4096,
        maxFileBytes: 1024,
      });
      const text = formatContextPackage(context);
      expect(text).not.toContain(secret);
      expect(JSON.stringify(context)).not.toContain(secret);
      expect(text).not.toContain("private/credentials.env");
    } finally {
      fixture.cleanup();
    }
  });

  test("the budget limits are validated with a stable code", () => {
    const fixture = makeRepo({ "a.txt": "a\n" });
    try {
      const base = { repo: fixture.repo, base: fixture.base, allow: ["a.txt"] };
      expect(errorCode(() => buildContextPackage({ ...base, maxBytes: 0 }))).toBe("limit");
      expect(errorCode(() => buildContextPackage({ ...base, maxFileBytes: 0 }))).toBe("limit");
      expect(errorCode(() => buildContextPackage({ ...base, maxBytes: 1.5 }))).toBe("limit");
      expect(errorCode(() => buildContextPackage({ ...base, base: "not-a-commit" }))).toBe(
        "context",
      );
      expect(errorCode(() => buildContextPackage({ ...base, allow: [] }))).toBe("context");
    } finally {
      fixture.cleanup();
    }
  });

  test("a package value is validated before it is trusted", () => {
    const fixture = makeRepo({ "a.txt": "a\n" });
    try {
      const valid = buildContextPackage({
        repo: fixture.repo,
        base: fixture.base,
        allow: ["a.txt"],
        maxBytes: 100,
        maxFileBytes: 100,
      });
      expect(parseContextPackage(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
      const absolute = { ...valid, files: [{ ...valid.files[0], path: "/etc/passwd" }] };
      expect(errorCode(() => parseContextPackage(absolute))).toBe("context");
      const traversal = { ...valid, files: [{ ...valid.files[0], path: "../escape.txt" }] };
      expect(errorCode(() => parseContextPackage(traversal))).toBe("context");
      expect(errorCode(() => parseContextPackage({ ...valid, schema: "context/2" }))).toBe(
        "context",
      );
    } finally {
      fixture.cleanup();
    }
  });

  test("findings must point inside the package", () => {
    const fixture = makeRepo({ "a.txt": "one\ntwo\nthree\n" });
    try {
      const context = buildContextPackage({
        repo: fixture.repo,
        base: fixture.base,
        allow: ["a.txt"],
        maxBytes: 100,
        maxFileBytes: 100,
      });
      expect(() =>
        assertFindingsWithinContext([{ path: "a.txt", line: 3 }], context),
      ).not.toThrow();
      expect(() =>
        assertFindingsWithinContext([{ path: "a.txt", line: null }], context),
      ).not.toThrow();
      expect(
        errorCode(() => assertFindingsWithinContext([{ path: "b.txt", line: 1 }], context)),
      ).toBe("context");
      expect(
        errorCode(() => assertFindingsWithinContext([{ path: "a.txt", line: 9 }], context)),
      ).toBe("context");
    } finally {
      fixture.cleanup();
    }
  });
});
