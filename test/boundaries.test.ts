import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import { BUNDLED_PLUGINS } from "../src/plugins";

const SRC = new URL("../src/", import.meta.url).pathname;
const PACKAGES = new URL("../packages/", import.meta.url).pathname;
const TEST_HELPERS = new URL("./", import.meta.url).pathname;
const BOUNDARIES = new URL("./boundaries/", import.meta.url).pathname;

const UNCHECKED = ["account-management", "probe-collector", "rulecheck-shadow"];

type ModuleName = string;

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

  test("only the settings migration and the drivers of its own VMs name a VM provider of Paws", () => {
    const named = ["config", "settings", "issue-vm", "dashboard"]
      .flatMap((module) => walk(join(SRC, module)))
      .filter((file) => !relative(SRC, file).startsWith(join("dashboard", "dist")))
      .filter((file) => /boat|exe-?_?\.?dev/i.test(`${file}\n${readFileSync(file, "utf8")}`))
      .map((file) => relative(SRC, file))
      .sort();
    expect(named).toEqual([
      join("config", "vm-options-migration.ts"),
      join("issue-vm", "index.ts"),
      join("issue-vm", "own-vms.ts"),
    ]);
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
        if (resolved.startsWith(PACKAGES)) continue;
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

const PLUGIN_RULE = "plugin-import-boundary";
const PLUGINS = join(SRC, "plugins");
const BUILTINS = join(PLUGINS, "builtins");

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function pluginImportViolations(
  unit: string,
  file: string,
  source: string,
  interfaces: readonly string[] = [join(PLUGINS, "api")],
): string[] {
  const parsed = parseSync(file, source);
  const violations = parsed.errors.map(
    ({ message }) => `[${PLUGIN_RULE}] ${relative(SRC, file)} could not be parsed: ${message}`,
  );
  function report(detail: string, offset: number) {
    const line = source.slice(0, offset).split("\n").length;
    violations.push(`[${PLUGIN_RULE}] ${relative(SRC, file)}:${line} ${detail}`);
  }
  function check(spec: string, offset: number) {
    const target = resolve(dirname(file), spec);
    if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
      if (
        isWithin(unit, target) ||
        interfaces.some((path) => target === path || target === `${path}.ts`)
      )
        return;
    } else if (!isAbsolute(spec) && !spec.startsWith("file:") && !spec.startsWith("#")) return;
    report(
      `imports ${JSON.stringify(spec)}; use the plugin API or files inside this plugin`,
      offset,
    );
  }
  new Visitor({
    ImportDeclaration(node) {
      check(node.source.value, node.source.start);
    },
    ExportNamedDeclaration(node) {
      if (node.source) check(node.source.value, node.source.start);
    },
    ExportAllDeclaration(node) {
      check(node.source.value, node.source.start);
    },
    ImportExpression(node) {
      const argument = node.source;
      if (argument.type === "Literal" && typeof argument.value === "string")
        check(argument.value, argument.start);
      else if (argument.type === "TemplateLiteral" && argument.expressions.length === 0) {
        const value = argument.quasis[0]?.value.cooked;
        if (typeof value === "string") check(value, argument.start);
      } else report("must use a literal dynamic import path", argument.start);
    },
    TSImportType(node) {
      check(node.source.value, node.source.start);
    },
    TSExternalModuleReference(node) {
      check(node.expression.value, node.expression.start);
    },
    CallExpression(node) {
      if (node.callee.type !== "Identifier" || node.callee.name !== "require") return;
      const argument = node.arguments[0];
      if (argument?.type === "Literal" && typeof argument.value === "string")
        check(argument.value, argument.start);
      else report("must use a literal require path", node.start);
    },
  }).visit(parsed.program);
  return violations;
}

describe("plugin import boundary", () => {
  const unit = join(BUILTINS, "example");
  const fixtureFile = join(unit, "parts", "nested.ts");

  test("rejects internal and sibling imports across literal module syntax", () => {
    const violations = pluginImportViolations(
      unit,
      fixtureFile,
      [
        'import { query } from "../../../../db";',
        'import type { Run } from "../../../../loop";',
        'import "../../../../db/bootstrap";',
        'export { log } from "../../../../journal";',
        'export type * from "../../../../workspace";',
        'export * from "../../other/index";',
        'const config = import("../../../../config");',
        "const paths = import(`../../../../core`);",
        'type Job = import("../../../../db").Job;',
        'import clock = require("../../../../scheduler");',
        'const read = require("../../../../settings");',
        'import { createPluginRegistry } from "../../../index.ts";',
      ].join("\n"),
    );
    expect(violations.map((message) => message.match(/nested\.ts:\d+/)?.[0])).toEqual(
      Array.from({ length: 12 }, (_, index) => `nested.ts:${index + 1}`),
    );
    expect(violations.every((message) => message.startsWith("[plugin-import-boundary]"))).toBe(
      true,
    );
  });

  test("allows its own files and the API while ignoring external packages and comments", () => {
    const source = [
      'import { definePlugin } from "../../../api.ts";',
      'export type { PluginDefinition } from "../../../api";',
      'import "../register";',
      'const data = import("./data.json");',
      'import { z } from "zod";',
      'import { join } from "node:path";',
      '// import "../../../../db";',
      'const documentation = `from "../../../../loop"`;',
    ].join("\n");
    expect(pluginImportViolations(unit, fixtureFile, source)).toEqual([]);
  });

  test("requires literal dynamic import and require paths", () => {
    const source = 'const path = "./local"; import(path); require(path);';
    expect(pluginImportViolations(unit, fixtureFile, source)).toEqual([
      "[plugin-import-boundary] plugins/builtins/example/parts/nested.ts:1 must use a literal dynamic import path",
      "[plugin-import-boundary] plugins/builtins/example/parts/nested.ts:1 must use a literal require path",
    ]);
  });

  test("built-in plugin source only imports the API and files in its own unit", () => {
    const violations: string[] = [];
    for (const entry of existsSync(BUILTINS)
      ? readdirSync(BUILTINS, { withFileTypes: true })
      : []) {
      if (entry.isFile() && !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      if (!entry.isDirectory()) {
        violations.push(`[${PLUGIN_RULE}] put ${entry.name} in a named built-in plugin directory`);
        continue;
      }
      const root = join(BUILTINS, entry.name);
      for (const file of walk(root)) {
        if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
        violations.push(...pluginImportViolations(root, file, readFileSync(file, "utf8")));
      }
    }
    expect(violations).toEqual([]);
  });

  test("a plugin package only imports the API and its own files", () => {
    const violations = pluginPackages().flatMap((root) =>
      walk(join(root, "src"))
        .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith(".test.ts"))
        .flatMap((file) => pluginImportViolations(root, file, readFileSync(file, "utf8"))),
    );
    expect(violations).toEqual([]);
  });

  test("the core imports the plugin packages only through src/plugins/index.ts", () => {
    const packages = pluginPackages();
    const importers = coreSources({ tests: true })
      .filter(({ file, source }) => packages.some((root) => packageReferences(root, file, source)))
      .map(({ file }) => relative(SRC, file));
    expect(importers).toEqual(["plugins/index.ts"]);
  });

  test("Paws ships only the plugins it names as shipped", () => {
    const file = join(SRC, "plugins/index.ts");
    let source = readFileSync(file, "utf8");
    // Why: Runners still start their own copy of each agent, and it needs these parts.
    for (const part of [
      "claude/src/session",
      "codex/src/session",
      "opencode/src/session",
      "codex/src/plugin",
    ]) {
      expect(source).toContain(`"../../packages/plugin-${part}"`);
      source = source.replace(`"../../packages/plugin-${part}"`, `"runner"`);
    }
    const shipped = pluginPackages()
      .filter((root) => packageReferences(root, file, source))
      .map((root) => relative(PACKAGES, root).replace(/^plugin-/, ""));
    const named = BUNDLED_PLUGINS.map(({ id }) => id).filter(
      (id) => !["github", "linear"].includes(id),
    );
    expect(shipped.sort()).toEqual(named.sort());
  });
});

const GITHUB = join(PACKAGES, "plugin-github");

/* Why: These reach more of Paws than a plugin may, so each has its own checks. */
const HOSTED_PACKAGES = ["plugin-github", "plugin-linear"];

function pluginPackages(): string[] {
  return readdirSync(PACKAGES)
    .filter((name) => !HOSTED_PACKAGES.includes(name))
    .map((name) => join(PACKAGES, name))
    .filter((root) => existsSync(join(root, "src")));
}

function coreSources({ tests = false } = {}) {
  return walk(SRC)
    .filter((file) => /\.[cm]?tsx?$/.test(file) && (tests || !/\.test\.tsx?$/.test(file)))
    .map((file) => ({ file, source: readFileSync(file, "utf8") }));
}

const GITHUB_REGISTRATION = "code-host/bundled.ts";
const GITHUB_EXCEPTIONS = [
  // Why: Sign-in with GitHub has no plugin interface yet. PAS-4608 gives it one and removes this entry.
  "auth/hosted-app.ts",
];

/* Why: Every relative path in the file counts, so a dynamic import and a require are found too. */
function packageReferences(root: string, file: string, source: string): number {
  const paths = [...source.matchAll(/["'`](\.[^"'`\n]+)["'`]/g)].filter(([, path]) =>
    isWithin(root, resolve(dirname(file), path!)),
  );
  const names = [
    ...source.matchAll(/(?:from|import|require)\s*\(?\s*["'`]@pmdroid\/paws-([^"'`/]+)/g),
  ].filter(([, name]) => name === relative(PACKAGES, root));
  return paths.length + names.length;
}

function gitHubReferences(file: string, source: string): number {
  return packageReferences(GITHUB, file, source);
}

function gitHubImportViolations(
  sources: readonly { file: string; source: string }[],
  exceptions: readonly string[] = GITHUB_EXCEPTIONS,
): string[] {
  const found = new Map(
    sources.map(({ file, source }) => [relative(SRC, file), gitHubReferences(file, source)]),
  );
  const violations = [...found]
    .filter(([file, count]) => {
      if (file === GITHUB_REGISTRATION) return count !== 1;
      return count > 0 && !exceptions.includes(file);
    })
    .map(([file, count]) =>
      file === GITHUB_REGISTRATION
        ? `${file} must import packages/plugin-github once, not ${count} times`
        : `${file} must not import packages/plugin-github; ask the active code host`,
    );
  for (const file of exceptions)
    if (!found.get(file))
      violations.push(`${file} no longer imports GitHub; remove it from GITHUB_EXCEPTIONS`);
  return violations;
}

describe("GitHub package", () => {
  test("only the line that registers it and sign-in import it", () => {
    expect(GITHUB_EXCEPTIONS).toHaveLength(1);
    expect(gitHubImportViolations(coreSources())).toEqual([]);
  });

  test("a trial import in the core fails, however it is written", () => {
    const file = join(SRC, "merge", "example.ts");
    for (const source of [
      'import { gitHub } from "../../packages/plugin-github/src";',
      'import type { Pull } from "../../packages/plugin-github/src/github";',
      'export * from "../../packages/plugin-github/src/host/github";',
      'const loaded = await import("../../packages/plugin-github/src/index.ts");',
      'type Host = import("../../packages/plugin-github/src").gitHub;',
      'const loaded = require("../../packages/plugin-github");',
      'import { gitHub } from "@pmdroid/paws-plugin-github/src";',
    ])
      expect(gitHubImportViolations([...coreSources(), { file, source }]), source).toEqual([
        "merge/example.ts must not import packages/plugin-github; ask the active code host",
      ]);
    expect(gitHubReferences(file, 'import { gitHub } from "../code-host/github";')).toBe(0);
  });

  test("names a second registration and a stale exception", () => {
    const line = 'import { gitHub } from "../../packages/plugin-github/src";\n';
    expect(
      gitHubImportViolations(
        [{ file: join(SRC, GITHUB_REGISTRATION), source: line.repeat(2) }],
        ["auth/gone.ts"],
      ),
    ).toEqual([
      "code-host/bundled.ts must import packages/plugin-github once, not 2 times",
      "auth/gone.ts no longer imports GitHub; remove it from GITHUB_EXCEPTIONS",
    ]);
  });

  // Why: deploy/linux/package.py leaves this package out of the runner's archive, so an import would stop the runner from starting.
  test("the runner doesn't load it", async () => {
    const loaded: string[] = [];
    await Bun.build({
      entrypoints: ["runner-cli/main.ts", "acp/ask-team-mcp.ts", "process/process-anchor.ts"].map(
        (file) => join(SRC, file),
      ),
      target: "bun",
      packages: "external",
      plugins: [
        {
          name: "record",
          setup(builder) {
            builder.onLoad({ filter: /\.(ts|json)$/ }, async ({ path }) => {
              loaded.push(path);
              const loader = path.endsWith(".json") ? "json" : "ts";
              return { loader, contents: await Bun.file(path).text() };
            });
          },
        },
      ],
    });
    expect(loaded).toContain(join(SRC, "runner-cli", "main.ts"));
    expect(loaded.length).toBeGreaterThan(100);
    expect(loaded.filter((path) => isWithin(GITHUB, path))).toEqual([]);
    // Why: The archive holds only src of each plugin package.
    expect(
      loaded
        .filter((path) => isWithin(PACKAGES, path))
        .filter((path) => relative(PACKAGES, path).split(sep)[1] !== "src"),
    ).toEqual([]);
  });

  test("it imports only the plugin interface and its own files", () => {
    const interfaces = [join(PLUGINS, "api"), join(PLUGINS, "bundled-host")];
    const own = walk(join(GITHUB, "src")).filter((file) => !file.endsWith(".test.ts"));
    expect(own.length).toBeGreaterThan(0);
    expect(
      own.flatMap((file) =>
        pluginImportViolations(GITHUB, file, readFileSync(file, "utf8"), interfaces),
      ),
    ).toEqual([]);
    const file = join(GITHUB, "src", "example.ts");
    for (const target of ["core", "journal", "git", "plugins", "db"])
      expect(
        pluginImportViolations(GITHUB, file, `import "../../../src/${target}";`, interfaces),
      ).toHaveLength(1);
  });
});

describe("Linear package", () => {
  const LINEAR = join(PACKAGES, "plugin-linear");

  test("only src/linear imports it", () => {
    const importers = walk(SRC)
      .filter((file) => file.endsWith(".ts") && moduleOf(file) !== "linear")
      .filter((file) => packageReferences(LINEAR, file, readFileSync(file, "utf8")) > 0)
      .map((file) => relative(SRC, file));
    expect(importers).toEqual([]);
    const loaded = 'await import("../../packages/plugin-linear/src/index.ts");';
    expect(packageReferences(LINEAR, join(SRC, "merge", "example.ts"), loaded)).toBe(1);
  });

  test("it imports only the plugin interface and its own files", () => {
    const interfaces = [join(PLUGINS, "api"), join(PLUGINS, "bundled-host")];
    const own = walk(join(LINEAR, "src")).filter((file) => !file.endsWith(".test.ts"));
    expect(own.length).toBeGreaterThan(0);
    expect(
      own.flatMap((file) =>
        pluginImportViolations(LINEAR, file, readFileSync(file, "utf8"), interfaces),
      ),
    ).toEqual([]);
  });
});

const LINEAR_IMPORTERS = [
  "index.ts",
  "intake/dependencies.ts",
  "intake/intake.ts",
  "intake/reconciliation.ts",
  "loop/artifacts.ts",
  "loop/dispatch.ts",
  "loop/failed-issue-sweep.ts",
  "loop/github-integration.ts",
  "loop/input-files.ts",
  "loop/issue-split.ts",
  "loop/linear-administration.ts",
  "loop/linear-comments.ts",
  "loop/linear-link-ask.ts",
  "loop/linear-routing.ts",
  "loop/linear-task-access.ts",
  "loop/linear-tools.ts",
  "loop/linked-pull.ts",
  "loop/orchestrator.ts",
  "loop/progress-posts.ts",
  "loop/project-teams.ts",
  "loop/session-activity.ts",
  "loop/untrusted-feedback.ts",
  "loop/wait-notes.ts",
  "onboarding/reconnect.ts",
  "onboarding/route.ts",
  "server/hoot-integration.ts",
  "server/hoot-links.ts",
  "server/issue-vm-debug.ts",
  "server/serve.ts",
  "source-wiring/linear-sign-in-auth.ts",
  "source-wiring/wiring.ts",
  "workspace/access.ts",
  "workspace/eligibility.ts",
  "workspace/linear-actions.ts",
  "workspace/member-sync.ts",
];

function importsLinear(file: string, source: string): boolean {
  return imports(source).some((spec) => {
    if (!spec.startsWith(".")) return false;
    const target = relative(SRC, resolve(dirname(file), spec));
    return target === "linear" || target.startsWith("linear/");
  });
}

function linearImportViolations(importers: readonly string[], listed: readonly string[]): string[] {
  return [
    ...importers
      .filter((file) => !listed.includes(file))
      .map((file) => `${file} must not import src/linear`),
    ...listed
      .filter((file) => !importers.includes(file))
      .map((file) => `${file} no longer imports src/linear; remove it from LINEAR_IMPORTERS`),
  ];
}

describe("Linear imports", () => {
  test("no new file outside src/linear imports it", () => {
    const importers = walk(SRC)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => moduleOf(file) !== "linear")
      .filter((file) => importsLinear(file, readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file));
    expect(linearImportViolations(importers, LINEAR_IMPORTERS)).toEqual([]);
  });

  test("names a new importer and a stale entry", () => {
    const file = join(SRC, "merge", "example.ts");
    expect(importsLinear(file, 'import type { Tracker } from "../linear";')).toBe(true);
    expect(importsLinear(file, 'import { linearUrl } from "./linear";')).toBe(false);
    expect(linearImportViolations(["merge/example.ts"], ["loop/gone.ts"])).toEqual([
      "merge/example.ts must not import src/linear",
      "loop/gone.ts no longer imports src/linear; remove it from LINEAR_IMPORTERS",
    ]);
  });
});

/* Invariant: Export libraries stay inside their exporters so they can leave core. */
const EXPORT_LIBRARIES: readonly { pattern: RegExp; owners: readonly string[] }[] = [
  { pattern: /^hyparquet/, owners: ["../packages/plugin-cost-export/"] },
  { pattern: /^@(opentelemetry|grpc)\//, owners: ["../packages/plugin-opentelemetry/"] },
];

function exportLibraryViolations(file: string, source: string): string[] {
  const rel = relative(SRC, file).split(sep).join("/");
  const specs = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["'`]([^"'`]+)["'`]/g;
  return [...source.matchAll(specs)].flatMap(([, spec]) =>
    EXPORT_LIBRARIES.filter(
      ({ pattern, owners }) =>
        pattern.test(spec!) && !owners.some((owner) => rel === owner || rel.startsWith(owner)),
    ).map(() => `${rel} imports ${spec}`),
  );
}

describe("export library boundary", () => {
  test("rejects export libraries outside their exporters", () => {
    const at = (path: string) => join(SRC, path);
    expect(
      exportLibraryViolations(at("cost-export/rows.ts"), 'import { x } from "hyparquet";'),
    ).toEqual(["cost-export/rows.ts imports hyparquet"]);
    expect(
      exportLibraryViolations(at("loop/a.ts"), 'const m = await import("@opentelemetry/api");'),
    ).toEqual(["loop/a.ts imports @opentelemetry/api"]);
    expect(
      exportLibraryViolations(
        at("../packages/plugin-cost-export/src/plugin.ts"),
        'import "hyparquet-writer";',
      ),
    ).toEqual([]);
  });

  test("only the exporters import hyparquet, @opentelemetry or @grpc", () => {
    const violations = [SRC, PACKAGES]
      .flatMap(walk)
      .filter((file) => /\.(ts|tsx)$/.test(file) && !file.endsWith(".test.ts"))
      .flatMap((file) => exportLibraryViolations(file, readFileSync(file, "utf8")));
    expect(violations).toEqual([]);
  });

  test("nothing that imports the plugins loads an export library before it is used", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const files = new Set([join(SRC, "plugins/index.ts")]);
    const loaded: string[] = [];
    for (const file of files) {
      if (!file.endsWith(".ts")) continue;
      for (const { kind, path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
        if (kind === "dynamic-import") continue;
        if (path.startsWith(".")) files.add(Bun.resolveSync(path, dirname(file)));
        else if (EXPORT_LIBRARIES.some(({ pattern }) => pattern.test(path)))
          loaded.push(`${relative(SRC, file)} loads ${path}`);
      }
    }
    expect(files).toContain(join(SRC, "plugins/shipped.ts"));
    expect(loaded).toEqual([]);
  });
});
