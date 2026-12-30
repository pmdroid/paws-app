import { expect, test } from "bun:test";
import type { z } from "zod";
import { send } from "../src/http-contract";
import { repositoryContracts } from "../src/repository-checks";
import { repositorySetupContracts } from "../src/server";
import type { RepositoryChecksView } from "../src/dashboard";

const routes = { ...repositoryContracts, ...repositorySetupContracts };
type Reply<Name extends keyof typeof routes> = z.infer<(typeof routes)[Name]["responses"][200]>;
type Matches<Expected, Actual extends Expected> = Actual;
type Catalog = {
  signedIn: boolean;
  setupId?: string;
  login?: string;
  installations?: { id: string; account: string }[];
  installationId?: string | null;
  repositories?: { repository: string; private: boolean }[];
  teams?: { id: string; name: string; key: string }[];
  missingPermissions?: string[];
  mappings: { repository: string; teamId: string }[];
  cached?: boolean;
  refreshedAt?: number;
};
type DebugResult = {
  identifier: string;
  url: string;
  tracker: string;
  delegated: boolean;
  pawsUrl?: string | null;
  sessionStartedAt?: number | null;
  phase?: {
    phase: string;
    provider: string | null;
    providerLabel?: string;
    since: number;
    detail: string | null;
  } | null;
};
export type Replies = [
  Matches<{ repositories: string[] }, Reply<"list">>,
  Matches<RepositoryChecksView, Reply<"checks">>,
  Matches<
    Catalog | { installationUrl: string } | { reconnect: { installationId: string } },
    Reply<"catalog">
  >,
  Matches<{ authorizationUrl: string }, Reply<"connect">>,
  Matches<
    { ok: true } | { installationUrl: string } | { reconnect: { installationId: string } },
    Reply<"save">
  >,
  Matches<{ enabled?: boolean; tracker?: string; missing?: string }, Reply<"status">>,
  Matches<DebugResult, Reply<"inspect">>,
];
const repository = "acme/repo";
const examples = {
  policy: {
    ok: true,
    branch: "main",
    head: "a".repeat(40),
    config: "missing",
    checks: "invalid",
    agents: [],
    roles: [],
    checkIds: [],
    patch: "diff",
  },
  list: { repositories: [repository] },
  checks: {
    repository,
    mainCommit: "main",
    policyDigest: "digest",
    error: "configuration",
    rulecheck: "shadow",
    checks: [
      {
        id: "test",
        kind: "stage",
        file: "test.ts",
        paths: ["src"],
        except: ["docs"],
        minChangedLines: 5,
        after: ["build"],
        optional: true,
        skippedBy: ["docs"],
        addedBy: ["src"],
        plugin: { id: "runner", label: "Runner", version: "1", hold: "missing" },
      },
    ],
    routes: [{ name: "app", profile: "ts" }],
    preview: {
      error: "invalid",
      note: "no files",
      checks: [{ id: "test", runs: false, reason: "docs" }],
    },
  },
  catalog: {
    signedIn: true,
    setupId: "setup",
    login: "admin",
    installations: [{ id: "1", account: "acme", missingPermissions: ["checks"] }],
    installationId: "1",
    repositories: [{ repository, private: true }],
    teams: [{ id: "team", name: "Team", key: "TEAM" }],
    missingPermissions: ["checks"],
    mappings: [{ repository, teamId: "team" }],
    cached: true,
    refreshedAt: 1,
  },
  connect: { authorizationUrl: "https://github.com/login/oauth/authorize" },
  save: { ok: true },
  status: { enabled: true, tracker: "Tracker" },
  inspect: {
    identifier: "TEAM-1",
    url: "https://example.test/TEAM-1",
    tracker: "Tracker",
    delegated: true,
    pawsUrl: "/dashboard/issues/TEAM-1",
    sessionStartedAt: 1,
    phase: { phase: "ready", provider: "host", providerLabel: "Host", since: 2, detail: "ready" },
  },
} satisfies { [Name in keyof typeof routes]: Reply<Name> };

for (const name of Object.keys(examples) as (keyof typeof routes)[]) {
  test(`repository and VM ${name} retains all dashboard fields`, async () => {
    expect(await send(routes[name], 200, examples[name]).json()).toEqual(examples[name]);
  });
}

test("repository selection retains reconnect instructions and permission failures", async () => {
  for (const recovery of [
    { reconnect: { installationId: "1" } },
    { installationUrl: "https://example.com/install" },
  ]) {
    expect(await send(routes.save, 200, recovery).json()).toEqual(recovery);
  }
  for (const code of ["signin_required", "permissions_required"]) {
    const body = { error: "Refresh and try again.", code };
    expect(await send(routes.save, 409, body).json()).toEqual(body);
  }
});

test("repository selection accepts both setup flows and enforces mapping limits", () => {
  const mapping = { repository, teamId: "team" };
  const schema = routes.save.request;
  const first = { installationId: "1", setupId: "setup", mappings: [mapping] };
  expect(schema.parse(first)).toEqual(first);
  expect(schema.parse({ mappings: [] })).toEqual({ mappings: [] });
  expect(schema.safeParse({ mappings: Array(101).fill(mapping) }).success).toBe(false);
  expect(schema.safeParse({ mappings: [{ ...mapping, other: true }] }).success).toBe(false);
});
