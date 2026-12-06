import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRuleModesSteps, type Db } from "../src/db";
import {
  REPOSITORY_RULES_SETTINGS_PATH,
  handleRepositoryRulesSettingsRequest,
} from "../src/settings";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

let db: Db;
let close: () => Promise<void>;
let home: string;
let audits: string[];

beforeEach(async () => {
  ({ db, close } = await tempStore());
  home = mkdtempSync(join(tmpdir(), "repository-rules-"));
  audits = [];
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
  );
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceRepository).values([
      { workspaceId: "ws", repository: "acme/api", teamId: "t" },
      { workspaceId: "ws", repository: "acme/web", teamId: "t" },
    ]),
  );
});

afterEach(async () => {
  await close();
  rmSync(home, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function mirrorMain(repository: string, files: Record<string, string>) {
  const work = mkdtempSync(join(home, "work-"));
  git(work, "init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  git(work, "add", "-A");
  git(work, "commit", "-q", "--allow-empty", "-m", "main");
  const mirror = join(home, "repos", `${repository}.git`);
  mkdirSync(mirror, { recursive: true });
  git(mirror, "init", "-q", "--bare");
  git(mirror, "remote", "add", "origin", work);
  git(work, "push", "-q", "-f", mirror, "main:refs/remotes/origin/main");
}

function call(method: string, body?: unknown, role = "admin") {
  return handleRepositoryRulesSettingsRequest(
    new Request(`http://127.0.0.1${REPOSITORY_RULES_SETTINGS_PATH}`, {
      method,
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    {
      store: db,
      csrfToken: "csrf",
      workspaceId: "ws",
      pawsHome: home,
      role,
      userId: "u1",
      now: () => 50,
      audit: async (_action, subject) => {
        audits.push(subject);
      },
    },
  ) as Promise<Response>;
}

async function listed() {
  return ((await (await call("GET")).json()) as { repositories: unknown[] }).repositories;
}

test("a repository without a saved mode is shadow, and hasRules follows the mirror at main", async () => {
  expect(await listed()).toEqual([
    { repository: "acme/api", mode: "shadow", source: "default", hasRules: false },
    { repository: "acme/web", mode: "shadow", source: "default", hasRules: false },
  ]);
  mirrorMain("acme/api", { ".rulecheck/rules/a.rule.ts": "export {};\n" });
  mirrorMain("acme/web", { "README.md": "hi\n" });
  expect(await listed()).toEqual([
    { repository: "acme/api", mode: "shadow", source: "default", hasRules: true },
    { repository: "acme/web", mode: "shadow", source: "default", hasRules: false },
  ]);
});

test("an admin saves enforce; a member gets 403", async () => {
  const saved = await call("PUT", { repository: "Acme/API", mode: "enforce" });
  expect(saved.status).toBe(200);
  expect(await listed()).toContainEqual({
    repository: "acme/api",
    mode: "enforce",
    source: "dashboard",
    hasRules: false,
  });
  expect(await db.run((q) => repositoryRuleModesSteps(q, "ws"))).toEqual(
    new Map([["acme/api", "enforce"]]),
  );
  expect(audits).toEqual(["Set the rule mode of acme/api to enforce"]);

  for (const role of ["member", "observer"]) {
    expect((await call("PUT", { repository: "acme/api", mode: "shadow" }, role)).status).toBe(403);
    expect((await call("GET", undefined, role)).status).toBe(403);
  }
  expect((await call("PUT", { repository: "acme/api", mode: "shadow" })).status).toBe(200);
  expect(await listed()).toContainEqual({
    repository: "acme/api",
    mode: "shadow",
    source: "dashboard",
    hasRules: false,
  });
});

test("an unknown repository gets 404 and an unknown mode 400", async () => {
  expect((await call("PUT", { repository: "acme/other", mode: "enforce" })).status).toBe(404);
  expect((await call("PUT", { repository: "acme/api", mode: "off" })).status).toBe(400);
  expect(audits).toEqual([]);
});

test("main owns the effective mode and rejects changes without replacing the stored mode", async () => {
  expect((await call("PUT", { repository: "acme/api", mode: "shadow" })).status).toBe(200);
  mirrorMain("acme/api", { ".agents/paws.yaml": "version: 1\nrulecheck: { mode: enforce }\n" });

  expect(await listed()).toContainEqual({
    repository: "acme/api",
    mode: "enforce",
    source: "paws.yaml",
    hasRules: false,
  });
  const denied = await call("PUT", { repository: "Acme/API", mode: "enforce" });
  expect(denied.status).toBe(409);
  expect(await denied.json()).toEqual({
    error: "This setting comes from .agents/paws.yaml on main",
  });
  expect(await db.run((q) => repositoryRuleModesSteps(q, "ws"))).toEqual(
    new Map([["acme/api", "shadow"]]),
  );
  expect(audits).toHaveLength(1);
});
