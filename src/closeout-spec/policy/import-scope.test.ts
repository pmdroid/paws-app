import { expect, test } from "bun:test";
import { evaluate } from "../evaluate";
import { policyCanonicalJson, sha256Text } from "./canonical";
import { patternCovers } from "./paths";
import { loadMemoryPolicy, PUBLIC_POLICY_PATH } from "./resolve";

const command = (id: string, extra = "") =>
  `  - id: ${id}\n    kind: command\n    gate: beforePR\n    exec: ["true"]\n    timeoutSeconds: 30\n${extra}`;
const checks = (items: string, rest = "") => `specVersion: "0.1"\n${rest}items:\n${items}`;

const WEB = `  - as: web
    path: apps/web/.agents/checks.yaml
    paths: ["apps/web/**", "packages/ui/**"]
    dir: apps/web
`;
const MONOREPO = {
  [PUBLIC_POLICY_PATH]: `specVersion: "0.1"
imports:
${WEB}  - as: engine
    path: apps/engine/.agents/checks.yaml
    paths: ["apps/engine/"]
    except: ["**/*.md"]
    dir: apps/engine
items:
${command("lint")}`,
  "apps/web/.agents/checks.yaml": checks(
    command("test") + command("e2e", '    paths: ["apps/web/src/pages/**"]\n    dir: e2e\n'),
  ),
  "apps/engine/.agents/checks.yaml": checks(command("test")),
};

function load(files: Record<string, string>) {
  return loadMemoryPolicy(
    new Map(Object.entries(files).map(([path, text]) => [path, new TextEncoder().encode(text)])),
  );
}

function loaded(files: Record<string, string>) {
  const result = load(files);
  if (!result.ok || result.absent) throw new Error(result.ok ? "absent" : result.message);
  return result.policy;
}

const failure = (files: Record<string, string>) => {
  const result = load(files);
  return result.ok ? undefined : result.message;
};

function required(paths: string[]) {
  const decision = evaluate({ source: "repo", ...loaded(MONOREPO) }, [], {
    base: "base",
    head: "head",
    task: "task",
    gate: "beforePR",
    candidate: { session: "s", model: "m", provider: "p" },
    changedPaths: paths,
  });
  return decision.items.filter(({ state }) => state !== "skipped").map(({ id }) => id);
}

test("a change runs the checks of the apps it touches", () => {
  expect(required(["apps/web/src/app.ts"])).toEqual(["web/test", "lint"]);
  expect(required(["apps/web/src/pages/home.ts"])).toEqual(["web/test", "web/e2e", "lint"]);
  expect(required(["packages/ui/button.ts"])).toEqual(["web/test", "lint"]);
  expect(required(["apps/engine/main.go", "apps/web/app.ts"])).toEqual([
    "web/test",
    "engine/test",
    "lint",
  ]);
  expect(required(["apps/engine/README.md"])).toEqual(["lint"]);
  expect(required(["package.json"])).toEqual(["lint"]);
});

test("a check runs in its own dir inside the import's dir", () => {
  expect(
    loaded(MONOREPO).items.map((item) => [item.id, "dir" in item ? item.dir : undefined]),
  ).toEqual([
    ["web/test", "apps/web"],
    ["web/e2e", "apps/web/e2e"],
    ["engine/test", "apps/engine"],
    ["lint", undefined],
  ]);
  const roots = (entry: string) => ({
    ...MONOREPO,
    "apps/web/.agents/checks.yaml": checks(
      command("test", `    select: { runner: pytest, package_roots: ["${entry}"] }\n`).replace(
        '"true"',
        '"pytest"',
      ),
    ),
  });
  expect(failure(roots("apps/web/src"))).toBeUndefined();
  expect(failure(roots("src"))).toBe(
    "apps/web/.agents/checks.yaml: item test: select.package_roots entry src is outside dir apps/web",
  );
});

test("a nested import narrows the scope around it", () => {
  const nested = (scope: string) => ({
    ...MONOREPO,
    "apps/web/.agents/checks.yaml": `specVersion: "0.1"\nimports:\n  - as: api\n    path: api.yaml\n${scope}`,
    "api.yaml": checks(command("test")),
  });
  expect(
    loaded(nested('    paths: ["apps/web/api/**"]\n    except: ["**/*.md"]\n    dir: api\n'))
      .items[0],
  ).toMatchObject({
    id: "web/api/test",
    paths: ["apps/web/api/**"],
    except: ["**/*.md"],
    dir: "apps/web/api",
  });
  expect(loaded(nested("")).items[0]).toMatchObject({
    paths: ["apps/web/**", "packages/ui/**"],
    dir: "apps/web",
  });
  expect(failure(nested('    paths: ["apps/**"]\n'))).toBe(
    "import web/api: path apps/** is outside the paths of import web: apps/web/**, packages/ui/**",
  );
});

test("a check outside its import's paths makes the policy invalid", () => {
  const files = {
    ...MONOREPO,
    "apps/web/.agents/checks.yaml": checks(command("e2e", '    paths: ["apps/engine/**"]\n')),
  };
  expect(failure(files)).toBe(
    "item web/e2e: path apps/engine/** is outside the paths of import web: apps/web/**, packages/ui/**",
  );
});

test("an import path that can match no file makes the policy invalid", () => {
  const files = {
    ...MONOREPO,
    [PUBLIC_POLICY_PATH]: MONOREPO[PUBLIC_POLICY_PATH]!.replace('"apps/web/**"', '"apps/*/"'),
  };
  expect(failure(files)).toBe(
    "import web: apps/*/ has a wildcard and ends in /, so it matches nothing; write apps/*/**",
  );
});

test("a pattern covers another only when it matches everything the other does", () => {
  for (const [outer, inner] of [
    ["apps/web/**", "apps/web/src/*.ts"],
    ["apps/web/", "apps/web/**"],
    ["apps/web/**", "apps/web/"],
    ["**/*.ts", "apps/**/*.ts"],
    ["apps/*/src/**", "apps/web/src/a.ts"],
    ["a?c", "a?c"],
    ["src/*", "src/*.ts"],
    ["**/*.ts", "**/*.test.ts"],
    ["apps/*/**", "apps/*-web/**"],
    ["src/**/*", "src/**/*.ts"],
  ] as const)
    expect([outer, inner, patternCovers(outer, inner)]).toEqual([outer, inner, true]);
  for (const [outer, inner] of [
    ["apps/web/**", "apps/webhook/**"],
    ["apps/*", "apps/**"],
    ["apps/web/**", "**/*.ts"],
    ["apps/?", "apps/*"],
    ["*.ts", "?.*"],
    ["apps/web/src/**", "apps/web/"],
  ] as const)
    expect([outer, inner, patternCovers(outer, inner)]).toEqual([outer, inner, false]);
});

test("every kind of check in an imported file gets the import's paths", () => {
  const items = `  - id: shot
    kind: evidence
    gate: beforePR
  - id: site
    kind: preview
    gate: beforePR
    approval: human
  - id: review
    kind: review
    gate: beforePR
    skill: .agents/skills/review/SKILL.md
    independence: { differentSession: true, differentModel: false }
    failOn: P1
  - id: scan
    kind: scan-app
    gate: beforePR
    config: {}
`;
  const resolved = loaded({
    ...MONOREPO,
    "apps/web/.agents/checks.yaml": checks(items),
    ".agents/skills/review/SKILL.md": "Review it.",
  }).items.filter(({ id }) => id.startsWith("web/"));
  expect(resolved.map(({ id, paths }) => [id, paths])).toEqual(
    ["shot", "site", "review", "scan"].map((id) => [
      `web/${id}`,
      ["apps/web/**", "packages/ui/**"],
    ]),
  );
});

test("a parser that ignores an import's scope computes another digest", () => {
  const { files, items, digest } = loaded(MONOREPO);
  const digestOf = (resolved: typeof items) =>
    `sha256:${sha256Text(policyCanonicalJson({ files, items: resolved, setup: [], rules: [] }))}`;
  expect(digestOf(items)).toBe(digest);
  for (const key of ["paths", "except", "dir"])
    expect(digestOf(items.map((item) => ({ ...item, [key]: undefined })))).not.toBe(digest);
});
