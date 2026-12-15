export class CardError extends Error {
  readonly code = "card";

  constructor(message: string) {
    super(message);
    this.name = "CardError";
  }
}

export interface Card {
  base: string;
  allow: string[];
  brief: string;
}

const BASE_PATTERN = /^[0-9a-f]{40}$/;

function normalizeAllowEntry(raw: string): string {
  let entry = raw.trim();
  if (entry.startsWith("./")) entry = entry.slice(2);
  if (entry.length === 0 || entry === "." || entry.includes("\\") || entry.includes("\0")) {
    throw new CardError("allowlist entries must be repository-relative paths");
  }
  const isDirectory = entry.endsWith("/");
  const trimmed = isDirectory ? entry.replace(/\/+$/, "") : entry;
  const segments = trimmed.split("/");
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:/.test(trimmed) ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new CardError("allowlist entries must be clean repository-relative paths");
  }
  if (segments[0] === ".git") throw new CardError("allowlist entries cannot target .git");
  return isDirectory ? `${trimmed}/` : trimmed;
}

export function isAllowedPath(path: string, allow: readonly string[]): boolean {
  return allow.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
}

export function parseCard(markdown: string): Card {
  const lines = markdown.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") throw new CardError("card must start with front matter");
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end === -1) throw new CardError("card front matter is not closed");
  let base = "";
  let allow: string[] = [];
  let readingAllow = false;
  for (const line of lines.slice(1, end)) {
    if (line.trim() === "") continue;
    if (readingAllow && /^\s+-\s+/.test(line)) {
      allow.push(normalizeAllowEntry(line.replace(/^\s+-\s+/, "")));
      continue;
    }
    readingAllow = false;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!match) throw new CardError("card front matter has an invalid line");
    const key = match[1] ?? "";
    const value = (match[2] ?? "").trim();
    if (key === "base") {
      base = value.toLowerCase();
    } else if (key === "allow") {
      if (value === "") {
        readingAllow = true;
      } else if (value.startsWith("[") && value.endsWith("]")) {
        const inner = value.slice(1, -1).trim();
        allow = inner === "" ? [] : inner.split(",").map((entry) => normalizeAllowEntry(entry));
      } else {
        throw new CardError("allow must be a list of paths");
      }
    } else {
      throw new CardError("unknown front matter field");
    }
  }
  if (!BASE_PATTERN.test(base)) throw new CardError("base must be a 40-character commit SHA");
  if (allow.length === 0) throw new CardError("allow must list at least one path");
  const brief = lines
    .slice(end + 1)
    .join("\n")
    .trim();
  if (brief.length === 0) throw new CardError("card brief is empty");
  return { base, allow, brief };
}
