import { afterEach, expect, test } from "bun:test";
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { decision } from "../src/closeout-spec";
import { claimWorkspaceModeSteps, addLocalRepositorySteps } from "../src/db";
import { closeoutRouteFor } from "../src/loop";
import { createRepositoryChecksHandler } from "../src/repository-checks";
import { parseRepositoryConfig } from "../src/repository-config";
import {
  CONFIG,
  closeRepositoryChecks,
  FILES,
  opened,
  POLICY,
  repositoryWith,
  workspace,
} from "./repository-checks-fixture";

afterEach(closeRepositoryChecks);

test("lists the checks on main with their file, plugin and profiles", async () => {
  const { view, main, configs } = await opened(FILES);
  const shown = await view();
  expect(shown.error).toBeUndefined();
  expect(shown).toMatchObject({ repository: "acme/web", mainCommit: main });
  expect(shown.routes).toEqual([
    { name: "docs", profile: "docs" },
    { name: "wide", profile: null },
    { name: "lost", profile: "gone" },
  ]);
  const checks = new Map(shown.checks.map((check) => [check.id, check]));
  expect(checks.get("web/e2e")).toMatchObject({
    file: "apps/web/checks.yaml",
    paths: ["apps/web/**"],
  });
  expect(checks.get("test")).toMatchObject({ file: ".agents/closeout.yaml", kind: "command" });
  expect(checks.get("types")).toMatchObject({ skippedBy: ["docs"], addedBy: [] });
  expect(checks.get("plan")).toMatchObject({ optional: true, addedBy: ["docs"] });
  expect(checks.get("blackbox")).toMatchObject({
    after: ["test"],
    plugin: {
      id: "black-box-verifier",
      hold: "blackbox needs the black-box-verifier plugin, which isn't installed.",
    },
  });
  expect(configs.get("blackbox")).toEqual({});
  expect(checks.get("blackbox")).not.toHaveProperty("stage");
  expect(shown.preview).toBeUndefined();
  expect(shown.rulecheck).toBeUndefined();
});

test("lists setup items with paws.yaml as their file", async () => {
  const config = `${CONFIG}setup:
  - { id: install, run: bun install --frozen-lockfile, paths: ["package.json"] }
  - { id: login, run: make login KEY=hidden, timeout: 90s }
`;
  const { view } = await opened({ ...FILES, ".agents/paws.yaml": config }, config);
  const shown = await view("?policy=1", "ada");
  expect(shown.policy?.preparation).toMatchObject([
    {
      ...{ id: "install", kind: "setup", file: ".agents/paws.yaml", timeoutSeconds: 600 },
      ...{ executable: "bun", command: "bun install --frozen-lockfile", paths: ["package.json"] },
    },
    { id: "login", file: ".agents/paws.yaml", timeoutSeconds: 90, command: "make …" },
  ]);
  expect(shown.checks.map(({ id }) => id)).not.toContain("install");
});

test.each([
  ["docs", ["docs/guide.md"]],
  ["docs", ["docs/a, b.md"]],
  ["docs", ["docs/legal/terms.md"]],
  ["docs", ["docs/guide.md", "src/app.ts"]],
  ["wide", ["docs/guide.md"]],
  [null, ["apps/web/page.tsx"]],
  [null, ["src/app.ts", "infra/main.tf"]],
] as const)("the preview skips what Closeout skips (%s, %j)", async (routeName, paths) => {
  const { view, repo, main, commit, read } = await opened(FILES);
  const query = new URLSearchParams({
    ...(routeName ? { route: routeName } : {}),
  });
  for (const path of paths) query.append("paths", path);
  const { preview } = await view(`?${query}`);
  const checksRoute = read.agents?.routing?.find(({ name }) => name === routeName);
  const route = closeoutRouteFor({ checksRoute, repositoryConfig: read });
  const judged = await decision({
    repo,
    base: main,
    head: commit(Object.fromEntries(paths.map((path) => [path, "x\n"]))),
    gate: "beforePR",
    task: "PAS-1",
    ...(route ? { route } : {}),
  });
  const skipped = judged.items.filter(({ state }) => state === "skipped");
  expect(skipped.length).toBeGreaterThan(0);
  expect(
    preview!.checks.filter(({ runs }) => !runs).map(({ id, reason }) => ({ id, reason })),
  ).toEqual(skipped.map(({ id, message }) => ({ id, reason: message })));
});

test("rules for Rulecheck on main show with their mode", async () => {
  const rules = { ...FILES, ".rulecheck/rules/a.yaml": "id: a\n" };
  expect(await (await opened(rules)).view()).toMatchObject({ rulecheck: "shadow" });
  const enforced = await (await opened(rules, `${CONFIG}rulecheck: { mode: enforce }\n`)).view();
  expect(enforced.rulecheck).toBe("enforce");
  expect(enforced.error).toBeUndefined();
});

test("a main that can't be read answers 503, not a broken policy", async () => {
  const { ask, read } = await opened(FILES);
  read.mainCommit = "0".repeat(40);
  const response = await ask("/acme/web/checks");
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: "Paws can't read main of acme/web right now. Try again.",
  });
});

test("a rule with an unknown profile gives Closeout's message", async () => {
  const { view } = await opened(FILES);
  const { preview } = await view("?paths=src/app.ts&route=lost");
  expect(preview!.error).toStartWith("The route lost asks for the profile gone");
  expect(preview!.checks).toEqual([]);
});

test("an invalid policy gives Closeout's message, and no policy gives none", async () => {
  const invalid = await opened({ ".agents/closeout.yaml": 'specVersion: "0.1"\nitems: nope\n' });
  const broken = await invalid.view();
  const judged = await decision({
    repo: invalid.repo,
    base: invalid.main,
    head: invalid.main,
    gate: "beforePR",
  });
  expect(broken.checks).toEqual([]);
  expect(broken.error).toBeTruthy();
  expect(JSON.stringify(judged)).toContain(JSON.stringify(broken.error).slice(1, -1));
  expect(broken.problem).toEqual({ file: ".agents/closeout.yaml", kind: "invalid" });

  const none = await (await opened({ "README.md": "hello\n" }, null)).view();
  expect(none).toMatchObject({ policyDigest: null, checks: [], routes: [] });
  expect(none.error).toBeUndefined();
  expect(none.problem).toBeUndefined();
});

const PROBE = "probes: [{ id: gone, probe: gone.ts, summary: Gone, failOn: P1 }]\n";
const PAWS = ".agents/paws.yaml";

test.each([
  ["names closeout.yaml", "closeout: { test: ci }\n", ".agents/closeout.yaml", {}],
  [
    "asks for too many fixes",
    "limits: { ci_fix_attempts: 0 }\n",
    "ci_fix_attempts",
    "ci_fix_attempts",
  ],
  ["has an unknown key", "extras: 1\n", "extras", "extras"],
  ["isn't YAML", "a: [\n", "invalid YAML", {}],
])("a paws.yaml that %s is the file with the problem", async (_, added, said, setting) => {
  const { view } = await opened(FILES, `version: 1\n${added}`);
  const shown = await view("?policy=1");
  expect(shown.error).toContain(said);
  expect(shown.problem).toEqual({
    ...{ file: PAWS, kind: "invalid" },
    ...(typeof setting === "string" ? { setting } : {}),
  });
  expect(shown.policyDigest).not.toBeNull();
});

test("a fault that Closeout finds in paws.yaml is not one of closeout.yaml", async () => {
  const config = `version: 1\n${PROBE}`;
  const { view } = await opened({ ...FILES, [PAWS]: config }, config);
  const shown = await view("?policy=1");
  expect(shown.error).toBe("probe is missing: gone.ts");
  expect(shown.problem).toEqual({ file: PAWS, kind: "invalid" });
});

test("a closeout.yaml that isn't a file can't be read", async () => {
  const { repo, commit, read, view } = await opened(FILES);
  const file = join(repo, ".agents/closeout.yaml");
  rmSync(file);
  symlinkSync("paws.yaml", file);
  read.mainCommit = commit({});
  const shown = await view("?policy=1");
  expect(shown.problem).toEqual({ file: ".agents/closeout.yaml", kind: "unreadable" });
});

test("an install that failed is the problem only while the files are fine", async () => {
  const fine = await opened(FILES);
  fine.read.installProblem = "OpenCode isn't on npm yet.";
  expect(await fine.view("?policy=1")).toMatchObject({
    error: "OpenCode isn't on npm yet.",
    problem: { file: PAWS, kind: "install" },
  });
  const broken = await opened({ ".agents/closeout.yaml": "items: nope\n" });
  broken.read.installProblem = "OpenCode isn't on npm yet.";
  expect((await broken.view("?policy=1")).problem?.file).toBe(".agents/closeout.yaml");
});

test("members see what admins see, and nobody else can open it", async () => {
  const { ask, view, handler } = await opened(FILES);
  expect(await view("", "bea")).toEqual(await view("", "ada"));
  expect(await (await ask("", "bea")).json()).toEqual({ repositories: ["acme/web"] });
  expect(await (await ask("", "cy")).json()).toEqual({ repositories: [] });
  const denied = await ask("/acme/web/checks", "cy");
  const unknown = await ask("/acme/nothing/checks", "cy");
  expect([denied.status, unknown.status]).toEqual([404, 404]);
  expect(await denied.text()).toBe(await unknown.text());
  expect((await ask("/acme/web/checks", "ada", { method: "POST" })).status).toBe(405);
  const anonymous = await handler(new Request("https://paws.example.test/api/repositories"));
  expect(anonymous.status).toBe(401);
});

test("refuses paths that aren't paths in the repository, and too many of them", async () => {
  const { ask } = await opened(FILES);
  const many = Array.from({ length: 201 }, (_, i) => `paths=f${i}`).join("&");
  for (const query of [
    "paths=../secret",
    "paths=/etc/passwd",
    "paths=a%00b",
    `paths=${"a".repeat(257)}`,
    many,
    `paths=a&x=${"b".repeat(8_192)}`,
    "paths=a&route=nothing",
  ])
    expect((await ask(`/acme/web/checks?${query}`)).status).toBe(400);
});

test("a CI mapping alone keeps the runner default and only run_in opts a command into PR CI", async () => {
  const { view } = await opened({
    ...FILES,
    ".agents/closeout.yaml": POLICY.replace("exec: [test]", 'exec: [test], ci: "test (*)"').replace(
      "exec: [types]",
      "exec: [types], ci: typecheck, run_in: ci",
    ),
  });
  const result = await view("?policy=1");
  expect(result.policy?.groups.find((group) => group.title === "Execution")?.facts).toEqual([
    { label: "Default command execution", value: "runner", source: "Default" },
    {
      label: "VM providers",
      value: "None named, so no new VM starts",
      source: ".agents/paws.yaml",
    },
    { label: "Run in CI", value: "types", source: ".agents/closeout.yaml" },
  ]);
});

test("effective policy exposes routing and retry facts but omits raw commands", async () => {
  const { view } = await opened({
    ...FILES,
    ".agents/closeout.yaml": POLICY.replace("exec: [test]", "exec: [bun, test, secret-argument]"),
  });
  const result = await view("?policy=1");
  expect(result.policy?.profiles).toEqual(["docs"]);
  expect(result.policy?.groups.map((g) => g.title)).toEqual([
    "Agents",
    "Execution",
    "Merge",
    "Retries & gates",
  ]);
  expect(result.checks.find((c) => c.id === "test")).toMatchObject({
    executable: "bun",
    command: "bun …",
    timeoutSeconds: 30,
    attempts: 3,
  });
  expect(JSON.stringify(result)).not.toContain("secret-argument");
});
test("a missing repository configuration cannot report a healthy policy", async () => {
  const { view } = await opened(FILES, null);
  const result = await view("?policy=1");
  expect(result.error).toContain(".agents/paws.yaml is missing");
  expect(result.problem).toEqual({ file: PAWS, kind: "missing" });
  expect(result.policy).toBeUndefined();
});
test("only registered local folders are listed and checked by their owner, without paths", async () => {
  const { db, as } = await workspace();
  const id = "local:01HFXB0E4Q7J3SYXAF6XDVFG56";
  await db.run(function* (q) {
    yield* claimWorkspaceModeSteps(q, "local");
    yield* addLocalRepositorySteps(q, {
      workspaceId: "ws-1",
      actorId: "ada",
      id,
      name: "demo",
      branch: "release",
      registeredAt: 2,
      path: "/private/path",
    });
  });
  const { repo, main } = repositoryWith(FILES);
  const reads: string[] = [];
  const handler = createRepositoryChecksHandler({
    store: db,
    mirror: () => repo,
    readConfig: async (name) => {
      reads.push(name);
      return { ...parseRepositoryConfig(CONFIG), mainCommit: main };
    },
    plugin: async () => ({ label: "Verify" }),
  });
  const get = (path: string, member = false) =>
    handler(new Request("https://example.test/api/repositories" + path), {
      ...as(member ? "bea" : "ada"),
      role: member ? "member" : "admin",
    });
  const url = id.replace("local:", "_local/");
  expect(await (await get("")).json()).toEqual({
    repositories: [],
    folders: [{ id: url, name: "demo", branch: "release" }],
  });
  expect((await get("/" + url + "/checks", true)).status).toBe(404);
  expect((await get("/_local/another/checks")).status).toBe(404);
  expect(reads).toEqual([]);
  const response = await get("/" + url + "/checks?policy=1");
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain("/private/path");
  expect(text).not.toContain('"title":"Merge"');
  expect(reads).toEqual([id]);
});
