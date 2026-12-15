import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const workflowPath = join(import.meta.dir, "../../.github/workflows/ci.yml");
const workflow = readFileSync(workflowPath, "utf8");
const lines = workflow.split("\n");

function step(marker: string): string {
  const start = lines.findIndex((line) => line.trim().startsWith(`- name: ${marker}`));
  if (start === -1) return "";
  const indent = lines[start]?.match(/^\s*/)?.[0].length ?? 0;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;
    const currentIndent = line.match(/^\s*/)?.[0].length ?? 0;
    if (currentIndent <= indent) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

describe("ci workflow secret scan", () => {
  test("gitleaks is installed pinned and checksum-verified", () => {
    const install = step("Install gitleaks");
    expect(install).not.toBe("");
    expect(workflow).toMatch(/GITLEAKS_VERSION:\s*\d+\.\d+\.\d+/);
    expect(workflow).toMatch(/GITLEAKS_SHA256:\s*[0-9a-f]{64}/);
    expect(install).toContain("GITLEAKS_VERSION");
    expect(install).toContain("GITLEAKS_SHA256");
    expect(install).toMatch(/releases\/download\/v\$\{GITLEAKS_VERSION\}/);
    expect(install).toContain("sha256sum -c -");
  });

  test("the tree and the commit range are scanned", () => {
    const tree = step("Gitleaks tree");
    const range = step("Gitleaks range");
    expect(tree).toMatch(/"\$RUNNER_TEMP\/gitleaks" dir \./);
    expect(tree).toContain("--config .gitleaks.toml");
    expect(tree).toContain("--exit-code 1");
    expect(range).toMatch(/"\$RUNNER_TEMP\/gitleaks" git \./);
    expect(range).toContain("--log-opts=");
    expect(range).toContain("--config .gitleaks.toml");
    expect(range).toContain("--exit-code 1");
  });

  test("a runtime synthetic secret is detected before the real scans", () => {
    const selfTest = step("Gitleaks self-test");
    expect(selfTest).not.toBe("");
    expect(selfTest).toContain("openssl rand");
    expect(selfTest).toContain("ghp_");
    expect(selfTest).toMatch(/"\$RUNNER_TEMP\/gitleaks" dir \./);
    expect(selfTest).toContain("--config");
    expect(selfTest).toContain("--exit-code 1");
    expect(selfTest).toMatch(/if \[ "\$code" -ne 1 \]/);
    expect(workflow).not.toMatch(/ghp_[A-Za-z0-9]{36}/);
    const installAt = workflow.indexOf("- name: Install gitleaks");
    const selfTestAt = workflow.indexOf("- name: Gitleaks self-test");
    const treeAt = workflow.indexOf("- name: Gitleaks tree");
    const rangeAt = workflow.indexOf("- name: Gitleaks range");
    expect(installAt).toBeGreaterThan(-1);
    expect(selfTestAt).toBeGreaterThan(installAt);
    expect(treeAt).toBeGreaterThan(selfTestAt);
    expect(rangeAt).toBeGreaterThan(treeAt);
  });
});
