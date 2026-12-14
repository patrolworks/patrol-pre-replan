import { describe, expect, test } from "bun:test";
import { scanText } from "../scripts/ci/check-machine-paths.ts";

function joined(...parts: string[]): string {
  return parts.join("");
}

describe("smoke", () => {
  test("the runtime and test runner work", () => {
    expect(1 + 1).toBe(2);
  });

  test("repository-relative text has no machine paths", () => {
    const text = ["test/tmp/ok.txt", "src/app.ts", "https://example.com/path/page"].join("\n");
    expect(scanText("sample.txt", text)).toEqual([]);
  });

  test("home and temporary paths are flagged with file and line", () => {
    const text = [
      "fine",
      joined("/", "Users/", "alice/work"),
      joined("/", "tmp/", "scratch.txt"),
      joined("/", "home/", "alice/work"),
      joined("/", "private/", "tmp/file"),
      joined("/", "var/", "folders/ab/cd"),
    ].join("\n");
    const findings = scanText("sample.txt", text);
    expect(findings.map((finding) => finding.line)).toEqual([2, 3, 4, 5, 6]);
    expect(findings.every((finding) => finding.file === "sample.txt")).toBe(true);
    expect(findings.map((finding) => finding.label)).toEqual([
      "a macOS home path",
      "a shared temporary directory",
      "a Linux home path",
      "a macOS temporary path",
      "a macOS per-user temporary folder",
    ]);
  });
});
