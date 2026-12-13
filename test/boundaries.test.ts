import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const SRC = new URL("../src/", import.meta.url).pathname;
const TEST_HELPERS = new URL("./", import.meta.url).pathname;
const BOUNDARIES = new URL("./boundaries/", import.meta.url).pathname;

/** Directories under `src/` that have no boundary file: their files count as `root`. */
const UNCHECKED = ["account-management", "probe-collector", "rulecheck-shadow"];

type ModuleName = string;

/**
 * Who may import whose public index, one file per module in `test/boundaries/`.
 * Enforced so parallel issues stay in their directory.
 */
const ALLOWED: Record<ModuleName, readonly ModuleName[]> = {};
for (const file of readdirSync(BOUNDARIES).sort()) {
  if (!file.endsWith(".ts")) continue;
  const module: { default: readonly ModuleName[] } = await import(join(BOUNDARIES, file));
  ALLOWED[file.slice(0, -".ts".length)] = module.default;
}

const MODULES = Object.keys(ALLOWED).filter((name) => name !== "root");

describe("module boundaries", () => {
  test("core imports no Node built-ins, because the dashboard bundle includes it", () => {
    const nodeImports = walk(join(SRC, "core"))
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => /from\s+"node:|require\(\s*"node:/.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file));
    expect(nodeImports).toEqual([]);
  });

  test("every src directory has a boundary file and every boundary file names a src directory", () => {
    const directories = readdirSync(SRC)
      .filter((entry) => statSync(join(SRC, entry)).isDirectory())
      .filter((entry) => !UNCHECKED.includes(entry))
      .sort();
    expect(directories.filter((name) => !MODULES.includes(name))).toEqual([]);
    expect(MODULES.filter((name) => !directories.includes(name))).toEqual([]);
  });

  test("every module has an index and only imports allowed public APIs", () => {
    for (const name of MODULES) {
      expect(statSync(join(SRC, name, "index.ts")).isFile()).toBe(true);
    }
    const violations: string[] = [];
    for (const file of walk(SRC)) {
      if (!file.endsWith(".ts")) continue;
      const importer = moduleOf(file);
      const text = readFileSync(file, "utf8");
      for (const spec of imports(text)) {
        if (!spec.startsWith(".")) continue;
        const resolved = resolve(dirname(file), spec);
        if (file.endsWith(".test.ts") && resolved.startsWith(TEST_HELPERS)) continue;
        const target = moduleOf(resolved);
        if (target === importer) continue;
        const rel = relative(SRC, resolved);
        if (!isPublicApi(rel)) {
          violations.push(`${relative(SRC, file)} imports ${spec} (deep)`);
          continue;
        }
        const allowed = ALLOWED[importer]!;
        if (!allowed.includes(target)) {
          violations.push(`${relative(SRC, file)} imports ${target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
  test("src never unwraps a database promise synchronously", () => {
    const bridge = /\b(settled|immediate)\b/;
    const violations: string[] = [];
    for (const file of walk(SRC)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(
        /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g,
      )) {
        const spec = match[2]!;
        if (!spec.startsWith(".")) continue;
        const target = relative(SRC, resolve(dirname(file), spec));
        if ((target === "db" || target.startsWith("db/")) && bridge.test(match[1]!))
          violations.push(`${relative(SRC, file)} imports ${match[1]!.trim()} from ${spec}`);
      }
    }
    for (const name of ["db/index.ts", "db/db.ts"]) {
      const text = readFileSync(join(SRC, name), "utf8");
      if (/export\s+(?:async\s+)?function\*?\s+(settled|immediate)\b/.test(text))
        violations.push(`${name} declares the sync bridge`);
      for (const match of text.matchAll(/export\s*\{([^}]*)\}/g))
        if (bridge.test(match[1]!)) violations.push(`${name} exports the sync bridge`);
      if (/export \* from "\.\/tx"/.test(text)) violations.push(`${name} re-exports ./tx`);
    }
    expect(existsSync(join(SRC, "db", "tx.ts"))).toBe(false);
    expect(violations).toEqual([]);
  });
  test("return and question callers use the shared operations", () => {
    for (const file of walk(SRC)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.endsWith("-harness.ts"))
        continue;
      const source = readFileSync(file, "utf8");
      if (relative(SRC, file) !== "loop/operations.ts") {
        expect(
          source.match(/applyWorkItemEvent\([^;]*["']blocking_question["']/g),
          relative(SRC, file),
        ).toBeNull();
      }
    }
  });
});

function isPublicApi(rel: string): boolean {
  const parts = rel.split("/").filter((part) => part.length > 0);
  if (parts.length === 1) return isModule(parts[0]);
  if (parts.length === 2 && (parts[1] === "index" || parts[1] === "index.ts"))
    return isModule(parts[0]);
  return false;
}

function isModule(name: string | undefined): name is ModuleName {
  return name !== undefined && MODULES.includes(name);
}

function moduleOf(path: string): ModuleName | "root" {
  const rel = relative(SRC, path);
  const [top, second] = rel.split("/");
  if (top === undefined || top.length === 0 || (second === undefined && top.endsWith(".ts")))
    return "root";
  if (!isModule(top)) return "root";
  return top;
}

function imports(source: string): string[] {
  const found: string[] = [];
  const pattern = /from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(pattern)) {
    const spec = match[1];
    if (spec !== undefined) found.push(spec);
  }
  return found;
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}
