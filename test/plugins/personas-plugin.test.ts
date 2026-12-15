import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../..");
const PLUGINS_ROOT = join(repoRoot, "plugins");

interface ExpectedPlugin {
  dir: string;
  role: string;
  themes: string[];
}

const EXPECTED_PLUGINS: ExpectedPlugin[] = [
  {
    dir: "patrol-consultant",
    role: "consultant",
    themes: ["business-scope-validation", "wave-revalidation"],
  },
  {
    dir: "patrol-developer",
    role: "developer",
    themes: ["card-execution", "negative-proof", "pr-reporting", "test-boundaries"],
  },
  {
    dir: "patrol-orchestrator",
    role: "orchestrator",
    themes: [
      "docs-and-handoff",
      "orchestration-decisions",
      "parallelism-and-rotation",
      "paid-call-safety",
    ],
  },
  {
    dir: "patrol-reviewer",
    role: "reviewer",
    themes: ["docs-and-test-audit", "mutation-audit", "pr-review"],
  },
];
const PERSONA_NAMES = new Set([
  ...EXPECTED_PLUGINS.map((plugin) => plugin.dir),
  ...EXPECTED_PLUGINS.map((plugin) => plugin.role),
]);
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

function pluginRoot(plugin: ExpectedPlugin): string {
  return join(PLUGINS_ROOT, plugin.dir);
}

function expectedPluginFiles(plugin: ExpectedPlugin): string[] {
  return [
    `org.patrolworks.patrol/agents/${plugin.role}.md`,
    "plugin.json",
    ...plugin.themes.map((theme) => `skills/${theme}/SKILL.md`),
  ].sort();
}

function pluginFiles(root: string): string[] {
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("plugin root must be a real directory");
  }
  const realRoot = realpathSync(root);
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
  visit(root);
  return files.sort();
}

function readPluginFile(plugin: ExpectedPlugin, relativePath: string): string {
  const absolute = join(pluginRoot(plugin), relativePath);
  const stat = lstatSync(absolute);
  expect(stat.isSymbolicLink()).toBe(false);
  expect(stat.isFile()).toBe(true);
  return readFileSync(absolute, "utf8");
}

function readManifest(plugin: ExpectedPlugin): Record<string, unknown> {
  return asRecord(JSON.parse(readPluginFile(plugin, "plugin.json")) as unknown, "plugin.json");
}

function readSkills(plugin: ExpectedPlugin): Map<string, ParsedDocument> {
  const skillsDir = join(pluginRoot(plugin), "skills");
  const stat = lstatSync(skillsDir);
  expect(stat.isSymbolicLink()).toBe(false);
  expect(stat.isDirectory()).toBe(true);
  const themes = readdirSync(skillsDir).sort();
  expect(themes).toEqual([...plugin.themes].sort());
  const skills = new Map<string, ParsedDocument>();
  for (const theme of themes) {
    const directory = join(skillsDir, theme);
    const directoryStat = lstatSync(directory);
    expect(directoryStat.isSymbolicLink()).toBe(false);
    expect(directoryStat.isDirectory()).toBe(true);
    expect(readdirSync(directory)).toEqual(["SKILL.md"]);
    const file = join(directory, "SKILL.md");
    const fileStat = lstatSync(file);
    expect(fileStat.isSymbolicLink()).toBe(false);
    expect(fileStat.isFile()).toBe(true);
    skills.set(
      theme,
      parseFrontmatter(readFileSync(file, "utf8"), `${plugin.dir}/skills/${theme}/SKILL.md`),
    );
  }
  return skills;
}

describe("personas Agent Plugins packages", () => {
  test("contains exactly the four expected plugins with their expected regular files and no symlinks, escapes or README", () => {
    const pluginsStat = lstatSync(PLUGINS_ROOT);
    expect(pluginsStat.isSymbolicLink()).toBe(false);
    expect(pluginsStat.isDirectory()).toBe(true);
    expect(readdirSync(PLUGINS_ROOT).sort()).toEqual(EXPECTED_PLUGINS.map((plugin) => plugin.dir));
    const allThemes = new Set<string>();
    for (const plugin of EXPECTED_PLUGINS) {
      const root = pluginRoot(plugin);
      const stat = lstatSync(root);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isDirectory()).toBe(true);
      expect(pluginFiles(root)).toEqual(expectedPluginFiles(plugin));
      expect(existsSync(join(root, "README.md"))).toBe(false);
      for (const theme of plugin.themes) {
        expect(allThemes.has(theme)).toBe(false);
        expect(PERSONA_NAMES.has(theme)).toBe(false);
        allThemes.add(theme);
      }
    }
    expect(allThemes.size).toBe(13);
  });

  test("every plugin.json is a closed, typed Agent Plugins 1.0.0 manifest named after its directory", () => {
    for (const plugin of EXPECTED_PLUGINS) {
      const manifest = readManifest(plugin);
      expect(Object.keys(manifest).sort()).toEqual(MANIFEST_KEYS);
      expect(manifest.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
      expect(typeof manifest.name).toBe("string");
      const name = manifest.name as string;
      expect(name.length).toBeGreaterThanOrEqual(1);
      expect(name.length).toBeLessThanOrEqual(64);
      expect(name).toMatch(PLUGIN_NAME_PATTERN);
      expect(name.includes("--")).toBe(false);
      expect(name.includes("..")).toBe(false);
      expect(name).toBe(plugin.dir);
      expect(manifest.version).toBe("2.5.0");
      expect(typeof manifest.description).toBe("string");
      const description = manifest.description as string;
      expect(description.trim().length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(description.toLowerCase()).toContain(plugin.role);
      const author = asRecord(manifest.author, `${plugin.dir} author`);
      for (const key of Object.keys(author)) {
        expect(["name", "email", "url"]).toContain(key);
      }
      expect(author.name).toBe("Patrol Works");
      for (const key of ["email", "url"]) {
        if (author[key] !== undefined) {
          expect(typeof author[key]).toBe("string");
          expect((author[key] as string).trim().length).toBeGreaterThan(0);
        }
      }
      expect(manifest.license).toBe("MIT");
      expect(Array.isArray(manifest.keywords)).toBe(true);
      const keywords = manifest.keywords as unknown[];
      expect(keywords.length).toBeGreaterThan(0);
      for (const keyword of keywords) {
        expect(typeof keyword).toBe("string");
        expect((keyword as string).trim().length).toBeGreaterThan(0);
      }
    }
  });

  test("each plugin discovers exactly its expected immediate theme skills and no theme is named after a persona", () => {
    for (const plugin of EXPECTED_PLUGINS) {
      const skills = readSkills(plugin);
      for (const theme of skills.keys()) {
        expect(PERSONA_NAMES.has(theme)).toBe(false);
        expect(theme.startsWith("patrol-")).toBe(false);
      }
      expect([...skills.keys()].sort()).toEqual([...plugin.themes].sort());
    }
  });

  test("each theme SKILL.md follows the Agent Skills rules and theme metadata contract", () => {
    for (const plugin of EXPECTED_PLUGINS) {
      const skills = readSkills(plugin);
      for (const theme of plugin.themes) {
        const parsed = skills.get(theme);
        if (parsed === undefined) throw new Error(`missing parsed theme: ${theme}`);
        const { data, body } = parsed;
        expect(Object.keys(data).sort()).toEqual(["description", "metadata", "name"]);
        expect(data.name).toBe(theme);
        expect(theme.length).toBeLessThanOrEqual(64);
        expect(theme).toMatch(SKILL_NAME_PATTERN);
        expect(typeof data.description).toBe("string");
        const description = data.description as string;
        expect(description.trim().length).toBeGreaterThan(0);
        expect(description.length).toBeLessThanOrEqual(1024);
        const metadata = asRecord(data.metadata, `${theme} metadata`);
        expect(Object.keys(metadata).sort()).toEqual(["project", "theme", "version"]);
        for (const value of Object.values(metadata)) expect(typeof value).toBe("string");
        expect(metadata.project).toBe("patrol");
        expect(metadata.theme).toBe(theme);
        expect(metadata.version).toBe("2.5");
        expect(body.length).toBeGreaterThan(0);
      }
    }
  });

  test("each client extension agent references existing themes and covers every theme of its plugin", () => {
    for (const plugin of EXPECTED_PLUGINS) {
      const skills = readSkills(plugin);
      const relativeAgent = `org.patrolworks.patrol/agents/${plugin.role}.md`;
      const parsed = parseFrontmatter(
        readPluginFile(plugin, relativeAgent),
        `${plugin.dir}/${relativeAgent}`,
      );
      expect(Object.keys(parsed.data).sort()).toEqual(["description", "name", "skills"]);
      expect(parsed.data.name).toBe(plugin.dir);
      expect(typeof parsed.data.description).toBe("string");
      const description = parsed.data.description as string;
      expect(description.trim().length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(Array.isArray(parsed.data.skills)).toBe(true);
      const references = parsed.data.skills as unknown[];
      expect([...references].sort()).toEqual([...plugin.themes].sort());
      for (const reference of references) {
        expect(typeof reference).toBe("string");
        expect(skills.has(reference as string)).toBe(true);
      }
      for (const theme of plugin.themes) {
        expect(parsed.body).toContain(theme);
      }
      expect(parsed.body.length).toBeGreaterThan(0);
    }
  });
});
