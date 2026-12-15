import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../..");
const PLUGIN_ROOT = join(repoRoot, "plugins", "patrol-personas");
const SKILLS_DIR = join(PLUGIN_ROOT, "skills");
const AGENTS_DIR = join(PLUGIN_ROOT, "org.patrolworks.patrol", "agents");
const EXPECTED_SKILLS = [
  "patrol-consultant",
  "patrol-developer",
  "patrol-orchestrator",
  "patrol-reviewer",
];
const EXPECTED_AGENT_FILES = ["consultant.md", "developer.md", "orchestrator.md", "reviewer.md"];
const EXPECTED_PLUGIN_FILES = [
  "org.patrolworks.patrol/agents/consultant.md",
  "org.patrolworks.patrol/agents/developer.md",
  "org.patrolworks.patrol/agents/orchestrator.md",
  "org.patrolworks.patrol/agents/reviewer.md",
  "plugin.json",
  "skills/patrol-consultant/SKILL.md",
  "skills/patrol-developer/SKILL.md",
  "skills/patrol-orchestrator/SKILL.md",
  "skills/patrol-reviewer/SKILL.md",
];
const MANIFEST_KEYS = [
  "$schema",
  "author",
  "description",
  "keywords",
  "license",
  "name",
  "version",
];
const PLUGIN_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;
const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

interface ParsedDocument {
  data: Record<string, unknown>;
  body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label}: expected an object`);
  return value;
}

function unquote(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function parseFrontmatter(text: string, label: string): ParsedDocument {
  const lines = text.split("\n");
  if (lines[0] !== "---") throw new Error(`${label}: missing opening frontmatter delimiter`);
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      closing = index;
      break;
    }
  }
  if (closing === -1) throw new Error(`${label}: missing closing frontmatter delimiter`);
  const data: Record<string, unknown> = {};
  let lastKey: string | null = null;
  for (let index = 1; index < closing; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) continue;
    if (line.startsWith("  - ")) {
      if (lastKey === null) throw new Error(`${label}: list item without a key`);
      const existing = data[lastKey];
      let list: string[];
      if (Array.isArray(existing)) {
        list = existing as string[];
      } else if (existing === undefined || existing === "") {
        list = [];
        data[lastKey] = list;
      } else {
        throw new Error(`${label}: list item under a non-list field`);
      }
      const item = line.slice(4).trim();
      if (item.length === 0) throw new Error(`${label}: empty list item`);
      list.push(unquote(item));
      continue;
    }
    if (line.startsWith("  ")) {
      const match = /^ {2}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (match === null) throw new Error(`${label}: invalid nested frontmatter line`);
      if (lastKey === null) throw new Error(`${label}: nested value without a key`);
      const existing = data[lastKey];
      let map: Record<string, string>;
      if (isRecord(existing)) {
        map = existing as Record<string, string>;
      } else if (existing === undefined || existing === "") {
        map = {};
        data[lastKey] = map;
      } else {
        throw new Error(`${label}: nested map under a non-map field`);
      }
      const key = match[1] as string;
      const value = unquote((match[2] as string).trim());
      if (value.length === 0) throw new Error(`${label}: empty nested value`);
      if (Object.hasOwn(map, key)) throw new Error(`${label}: duplicate nested key`);
      map[key] = value;
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match === null) throw new Error(`${label}: invalid top-level frontmatter line`);
    const key = match[1] as string;
    const raw = (match[2] as string).trim();
    if (Object.hasOwn(data, key)) throw new Error(`${label}: duplicate key`);
    data[key] = raw.length === 0 ? "" : unquote(raw);
    lastKey = key;
  }
  return {
    data,
    body: lines
      .slice(closing + 1)
      .join("\n")
      .trim(),
  };
}

function pluginFiles(): string[] {
  const rootStat = lstatSync(PLUGIN_ROOT);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("plugin root must be a real directory");
  }
  const realRoot = realpathSync(PLUGIN_ROOT);
  const files: string[] = [];
  const visit = (absolute: string): void => {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) throw new Error(`symlink is not allowed: ${absolute}`);
    const real = realpathSync(absolute);
    const rel = relative(realRoot, real);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`path escapes plugin root: ${rel}`);
    }
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absolute).sort()) visit(join(absolute, entry));
      return;
    }
    if (!stat.isFile()) throw new Error(`non-regular entry: ${absolute}`);
    files.push(relative(realRoot, absolute).split("\\").join("/"));
  };
  visit(PLUGIN_ROOT);
  return files.sort();
}

function readSkills(): Map<string, ParsedDocument> {
  const skillDirs = readdirSync(SKILLS_DIR).sort();
  expect(skillDirs).toEqual([...EXPECTED_SKILLS].sort());
  const skills = new Map<string, ParsedDocument>();
  for (const name of skillDirs) {
    const directory = join(SKILLS_DIR, name);
    const directoryStat = lstatSync(directory);
    expect(directoryStat.isSymbolicLink()).toBe(false);
    expect(directoryStat.isDirectory()).toBe(true);
    expect(readdirSync(directory)).toEqual(["SKILL.md"]);
    const file = join(directory, "SKILL.md");
    const fileStat = lstatSync(file);
    expect(fileStat.isSymbolicLink()).toBe(false);
    expect(fileStat.isFile()).toBe(true);
    skills.set(name, parseFrontmatter(readFileSync(file, "utf8"), `skills/${name}/SKILL.md`));
  }
  return skills;
}

describe("personas Agent Plugins package", () => {
  test("contains only the expected regular files, with no symlinks, escapes or plugin README", () => {
    expect(existsSync(PLUGIN_ROOT)).toBe(true);
    expect(pluginFiles()).toEqual(EXPECTED_PLUGIN_FILES);
    expect(existsSync(join(PLUGIN_ROOT, "README.md"))).toBe(false);
  });

  test("plugin.json is a closed, typed Agent Plugins 1.0.0 manifest", () => {
    const manifestText = readFileSync(join(PLUGIN_ROOT, "plugin.json"), "utf8");
    const manifest = asRecord(JSON.parse(manifestText) as unknown, "plugin.json");
    expect(Object.keys(manifest).sort()).toEqual(MANIFEST_KEYS);
    expect(manifest.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    expect(typeof manifest.name).toBe("string");
    const name = manifest.name as string;
    expect(name.length).toBeGreaterThanOrEqual(1);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toMatch(PLUGIN_NAME_PATTERN);
    expect(name.includes("--")).toBe(false);
    expect(name.includes("..")).toBe(false);
    expect(name).toBe("patrol-personas");
    expect(manifest.version).toBe("2.5.0");
    expect(typeof manifest.description).toBe("string");
    const description = manifest.description as string;
    expect(description.trim().length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
    const author = asRecord(manifest.author, "author");
    for (const key of Object.keys(author)) {
      expect(["name", "email", "url"]).toContain(key);
    }
    expect(typeof author.name).toBe("string");
    expect((author.name as string).trim().length).toBeGreaterThan(0);
    for (const key of ["email", "url"]) {
      if (author[key] !== undefined) {
        expect(typeof author[key]).toBe("string");
        expect((author[key] as string).trim().length).toBeGreaterThan(0);
      }
    }
    expect(typeof manifest.license).toBe("string");
    expect((manifest.license as string).trim().length).toBeGreaterThan(0);
    expect(Array.isArray(manifest.keywords)).toBe(true);
    const keywords = manifest.keywords as unknown[];
    expect(keywords.length).toBeGreaterThan(0);
    for (const keyword of keywords) {
      expect(typeof keyword).toBe("string");
      expect((keyword as string).trim().length).toBeGreaterThan(0);
    }
  });

  test("discovers exactly four skills from immediate children of skills/ with regular SKILL.md", () => {
    const skills = readSkills();
    expect([...skills.keys()].sort()).toEqual([...EXPECTED_SKILLS].sort());
  });

  test("each skill frontmatter follows the Agent Skills rules and metadata contract", () => {
    const skills = readSkills();
    for (const skillName of EXPECTED_SKILLS) {
      const parsed = skills.get(skillName);
      if (parsed === undefined) throw new Error(`missing parsed skill: ${skillName}`);
      const { data, body } = parsed;
      expect(Object.keys(data).sort()).toEqual(["description", "metadata", "name"]);
      expect(data.name).toBe(skillName);
      expect(skillName.length).toBeLessThanOrEqual(64);
      expect(skillName).toMatch(SKILL_NAME_PATTERN);
      expect(typeof data.description).toBe("string");
      const description = data.description as string;
      expect(description.trim().length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(1024);
      const metadata = asRecord(data.metadata, `${skillName} metadata`);
      expect(Object.keys(metadata).sort()).toEqual(["project", "role", "version"]);
      for (const value of Object.values(metadata)) expect(typeof value).toBe("string");
      expect(metadata.project).toBe("patrol");
      expect(metadata.role).toBe(skillName.replace(/^patrol-/, ""));
      expect(metadata.version).toBe("2.5");
      expect(body.length).toBeGreaterThan(0);
    }
  });

  test("client extension agents have valid frontmatter and reference existing skills", () => {
    const skills = readSkills();
    expect(readdirSync(AGENTS_DIR).sort()).toEqual(EXPECTED_AGENT_FILES);
    for (const file of EXPECTED_AGENT_FILES) {
      const absolute = join(AGENTS_DIR, file);
      const stat = lstatSync(absolute);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isFile()).toBe(true);
      const parsed = parseFrontmatter(
        readFileSync(absolute, "utf8"),
        `org.patrolworks.patrol/agents/${file}`,
      );
      const role = file.replace(/\.md$/, "");
      expect(Object.keys(parsed.data).sort()).toEqual(["description", "name", "skills"]);
      expect(parsed.data.name).toBe(`patrol-${role}`);
      expect(typeof parsed.data.description).toBe("string");
      const description = parsed.data.description as string;
      expect(description.trim().length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(Array.isArray(parsed.data.skills)).toBe(true);
      const references = parsed.data.skills as unknown[];
      expect(references.length).toBeGreaterThan(0);
      for (const reference of references) {
        expect(typeof reference).toBe("string");
        expect(skills.has(reference as string)).toBe(true);
      }
      expect(references).toContain(`patrol-${role}`);
      expect(parsed.body.length).toBeGreaterThan(0);
    }
  });
});
