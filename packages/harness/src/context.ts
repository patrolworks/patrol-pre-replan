import { execFileSync } from "node:child_process";
import { isAllowedPath } from "../../core/src/card.ts";
import { HarnessError } from "./errors.ts";

/**
 * Deterministic context package: the files a review turn needs, taken from one commit of one repository.
 *
 * The package is a value, not a view of a working tree: entries come from the commit tree, in byte order of their
 * repository-relative paths, so two builds of the same commit are byte-identical and no filesystem ordering,
 * absolute path, environment value or credential can reach the prompt.
 */
export const CONTEXT_SCHEMA = "context/1";

export const DEFAULT_MAX_BYTES = 16_384;
export const DEFAULT_MAX_FILE_BYTES = 4_096;

export interface ContextOptions {
  repo: string;
  base: string;
  allow: readonly string[];
  maxBytes?: number;
  maxFileBytes?: number;
}

export type OmitReason = "budget" | "binary" | "symlink" | "submodule" | "secret" | "limit";

export interface ContextFile {
  path: string;
  bytes: number;
  totalBytes: number;
  lines: number;
  truncated: boolean;
  content: string;
}

export interface OmittedFile {
  path: string;
  reason: OmitReason;
}

export interface ContextPackage {
  schema: typeof CONTEXT_SCHEMA;
  base: string;
  allow: readonly string[];
  maxBytes: number;
  maxFileBytes: number;
  files: ContextFile[];
  omitted: OmittedFile[];
  bytes: number;
  truncated: boolean;
}

const BASE_PATTERN = /^[0-9a-f]{40}$/;
const SECRET_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{16,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{20,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
];

interface TreeEntry {
  mode: string;
  object: string;
  path: string;
}

function git(repo: string, args: string[], encoding: "utf8" | "buffer"): string | Buffer {
  try {
    return execFileSync("git", ["-C", repo, ...args], {
      encoding: encoding === "utf8" ? "utf8" : "buffer",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    throw new HarnessError("context", "repository cannot be read at the requested commit");
  }
}

function treeEntries(repo: string, base: string): TreeEntry[] {
  const raw = String(git(repo, ["ls-tree", "-r", "-z", "--full-tree", base], "utf8"));
  const entries: TreeEntry[] = [];
  for (const record of raw.split("\u0000")) {
    if (record === "") continue;
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/.exec(record);
    if (match === null) throw new HarnessError("context", "commit tree is unreadable");
    entries.push({
      mode: match[1] as string,
      object: match[3] as string,
      path: match[4] as string,
    });
  }
  return entries;
}

function blob(repo: string, object: string): Buffer {
  return git(repo, ["cat-file", "blob", object], "buffer") as Buffer;
}

function isBinary(bytes: Buffer): boolean {
  const window = bytes.subarray(0, 8000);
  for (const value of window) {
    if (value === 0) return true;
  }
  return false;
}

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/** Cut at a byte budget without splitting a UTF-8 sequence, so the included text is always valid. */
function truncateToBytes(text: string, limit: number): string {
  if (limit <= 0) return "";
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let end = limit;
  while (end > 0 && (bytes[end] as number) >= 0x80 && (bytes[end] as number) < 0xc0) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function assertBudget(label: string, value: number, minimum: number): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw new HarnessError("limit", `${label} must be an integer of at least ${minimum}`);
  }
}

function isSafePath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\")) return false;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return false;
  return segments[0] !== ".git";
}

export function buildContextPackage(options: ContextOptions): ContextPackage {
  if (!BASE_PATTERN.test(options.base)) {
    throw new HarnessError("context", "context base must be a 40-character commit SHA");
  }
  if (options.allow.length === 0) {
    throw new HarnessError("context", "context allowlist must list at least one path");
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  assertBudget("context byte limit", maxBytes, 1);
  assertBudget("context file limit", maxFileBytes, 1);

  const selected = treeEntries(options.repo, options.base)
    .filter((entry) => isSafePath(entry.path) && isAllowedPath(entry.path, options.allow))
    .sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));

  const files: ContextFile[] = [];
  const omitted: OmittedFile[] = [];
  let remaining = maxBytes;
  let truncated = false;

  for (const entry of selected) {
    if (entry.mode === "120000") {
      omitted.push({ path: entry.path, reason: "symlink" });
      continue;
    }
    if (entry.mode === "160000") {
      omitted.push({ path: entry.path, reason: "submodule" });
      continue;
    }
    if (entry.mode !== "100644" && entry.mode !== "100755") {
      omitted.push({ path: entry.path, reason: "limit" });
      continue;
    }
    const bytes = blob(options.repo, entry.object);
    if (isBinary(bytes)) {
      omitted.push({ path: entry.path, reason: "binary" });
      continue;
    }
    const text = bytes.toString("utf8");
    if (containsSecret(text)) {
      omitted.push({ path: entry.path, reason: "secret" });
      continue;
    }
    if (remaining <= 0) {
      omitted.push({ path: entry.path, reason: "budget" });
      continue;
    }
    const allowance = Math.min(maxFileBytes, remaining);
    const included = truncateToBytes(text, allowance);
    const includedBytes = Buffer.byteLength(included, "utf8");
    const cut = includedBytes < bytes.length;
    if (cut) truncated = true;
    files.push({
      path: entry.path,
      bytes: includedBytes,
      totalBytes: bytes.length,
      lines: included === "" ? 0 : included.split("\n").length,
      truncated: cut,
      content: included,
    });
    remaining -= includedBytes;
  }

  return {
    schema: CONTEXT_SCHEMA,
    base: options.base,
    allow: options.allow,
    maxBytes,
    maxFileBytes,
    files,
    omitted,
    bytes: maxBytes - remaining,
    truncated,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a package read from disk: same rules as a built one, so a hand-written example cannot cheat. */
export function parseContextPackage(raw: unknown): ContextPackage {
  function invalid(): never {
    throw new HarnessError("context", "context package is invalid");
  }
  if (!isRecord(raw) || raw.schema !== CONTEXT_SCHEMA) invalid();
  const record = raw as Record<string, unknown>;
  if (typeof record.base !== "string" || !BASE_PATTERN.test(record.base)) invalid();
  if (!Array.isArray(record.allow) || record.allow.some((entry) => typeof entry !== "string"))
    invalid();
  if (!Number.isInteger(record.maxBytes) || !Number.isInteger(record.maxFileBytes)) invalid();
  assertBudget("context byte limit", record.maxBytes as number, 1);
  assertBudget("context file limit", record.maxFileBytes as number, 1);
  if (!Number.isInteger(record.bytes) || typeof record.truncated !== "boolean") invalid();
  if (!Array.isArray(record.files) || !Array.isArray(record.omitted)) invalid();
  const files: ContextFile[] = [];
  for (const entry of record.files as unknown[]) {
    if (!isRecord(entry)) invalid();
    const file = entry as Record<string, unknown>;
    const path = file.path;
    const content = file.content;
    const bytes = file.bytes;
    const totalBytes = file.totalBytes;
    const lines = file.lines;
    const truncated = file.truncated;
    if (typeof path !== "string" || !isSafePath(path)) invalid();
    if (typeof content !== "string") invalid();
    if (!Number.isInteger(bytes) || !Number.isInteger(totalBytes)) invalid();
    if (!Number.isInteger(lines) || typeof truncated !== "boolean") invalid();
    files.push({
      path: path as string,
      bytes: bytes as number,
      totalBytes: totalBytes as number,
      lines: lines as number,
      truncated: truncated as boolean,
      content: content as string,
    });
  }
  const omitted: OmittedFile[] = [];
  for (const entry of record.omitted as unknown[]) {
    if (!isRecord(entry)) invalid();
    const item = entry as Record<string, unknown>;
    const path = item.path;
    const reason = item.reason;
    if (typeof path !== "string" || !isSafePath(path)) invalid();
    if (typeof reason !== "string") invalid();
    omitted.push({ path: path as string, reason: reason as OmitReason });
  }
  return {
    schema: CONTEXT_SCHEMA,
    base: record.base as string,
    allow: record.allow as string[],
    maxBytes: record.maxBytes as number,
    maxFileBytes: record.maxFileBytes as number,
    files,
    omitted,
    bytes: record.bytes as number,
    truncated: record.truncated as boolean,
  };
}

/** Stable text form used by the prompt: no absolute path, no environment value, no ordering ambiguity. */
export function formatContextPackage(context: ContextPackage): string {
  const lines: string[] = [
    `context/1 base ${context.base}`,
    `byte limit ${context.maxBytes}, file limit ${context.maxFileBytes}, used ${context.bytes}`,
    `files ${context.files.length}, omitted ${context.omitted.length}, truncated ${context.truncated ? "yes" : "no"}`,
  ];
  for (const file of context.files) {
    const cut = file.truncated ? `, truncated from ${file.totalBytes} bytes` : "";
    lines.push("", `--- ${file.path} (${file.bytes} bytes${cut}) ---`, file.content.trimEnd());
  }
  if (context.omitted.length > 0) {
    lines.push("", "omitted:");
    for (const entry of context.omitted) lines.push(`- ${entry.path} (${entry.reason})`);
  }
  return `${lines.join("\n")}\n`;
}

/** Every finding must point inside the package, so a review cannot cite a file it was never given. */
export function assertFindingsWithinContext(
  findings: readonly { path: string; line: number | null }[],
  context: ContextPackage,
): void {
  const byPath = new Map(context.files.map((file) => [file.path, file.lines]));
  for (const finding of findings) {
    const lines = byPath.get(finding.path);
    if (lines === undefined) {
      throw new HarnessError("context", "finding path is not part of the context package");
    }
    if (finding.line !== null && finding.line > lines) {
      throw new HarnessError("context", "finding line is outside the provided context");
    }
  }
}
