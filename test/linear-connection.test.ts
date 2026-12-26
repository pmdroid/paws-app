import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  createLinearAuth,
  createLinearLedger,
  openLinearConnection,
  writeStoredToken,
  type FetchLike,
} from "../src/linear";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const scope = { organizationId: "org-1", teamId: "team-1", projectId: "project-1" };
const app = { id: "app-1", app: true, organization: { id: "org-1", name: "Acme" } };

function fakeLinear(refreshes: string[] = []) {
  const operations: string[] = [];
  const answers: Record<string, unknown> = {
    PawsBrowserInstallation: { viewer: app },
    PawsInstallation: { viewer: app },
    PawsBrowserMembership: {
      viewer: app,
      user: {
        id: "user-1",
        active: true,
        guest: false,
        admin: true,
        organization: { id: "org-1" },
        teams: { nodes: [{ id: "team-1" }], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    },
    PawsRepositoryTeams: {
      viewer: app,
      teams: {
        nodes: [{ id: "team-1", name: "Engineering", key: "ENG" }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
    LinearProjectIssueStatus: {
      viewer: app,
      issues: {
        nodes: [
          {
            id: "issue-1",
            identifier: "ENG-1",
            url: null,
            team: { id: "team-1" },
            project: { id: "project-1" },
            state: { type: "started" },
            delegate: { id: "app-1" },
          },
        ],
      },
    },
    FindingOpenIssues: {
      issues: {
        nodes: [{ identifier: "ENG-2", title: "Open finding" }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  };
  const fetchImpl: FetchLike = async (input, init) => {
    if (String(input).includes("/oauth/token")) {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
      refreshes.push(body.get("refresh_token") ?? "");
      return Response.json({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 3600,
        scope: "read write",
      });
    }
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables?: { ids?: string[] };
    };
    const name = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    operations.push(name);
    if (name === "FindingIssueTarget") {
      const id = variables?.ids?.[0];
      return Response.json({
        data: {
          issue: { id: "related-1", team: { id: "team-1", states: { nodes: [] } }, project: null },
          issues: {
            nodes: [
              {
                id,
                identifier: "ENG-3",
                url: null,
                relations: { nodes: [{ type: "related", relatedIssue: { id: "related-1" } }] },
              },
            ],
          },
        },
      });
    }
    return Response.json({ data: answers[name] ?? null });
  };
  return { fetch: fetchImpl, operations };
}

async function stored(expiresAtMs = Date.now() + 3_600_000) {
  const db = (await tempStore()).db;
  const secretsDir = join(tempHome(), "secrets");
  await writeStoredToken(db, secretsDir, {
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAtMs,
    scope: "read write",
    actor: "app",
  });
  return { db, secretsDir };
}

test("opens no connection without a stored Linear token", async () => {
  const db = (await tempStore()).db;
  const secretsDir = join(tempHome(), "secrets");
  const linear = fakeLinear();
  expect(await openLinearConnection({ db, secretsDir, env: {}, fetch: linear.fetch })).toBeNull();
  expect(linear.operations).toEqual([]);
});

test("serves members, teams, Hoot and finding issues on the stored token", async () => {
  const { db, secretsDir } = await stored();
  const linear = fakeLinear();
  const ledger = createLinearLedger();
  const connection = await openLinearConnection({
    db,
    secretsDir,
    env: { LINEAR_CLIENT_ID: "client-1" },
    fetch: linear.fetch,
    ledger,
  });
  if (connection === null) throw new Error("Expected a connection");
  const signal = new AbortController().signal;
  expect(await connection.memberships.installation(signal)).toEqual({
    id: "org-1",
    name: "Acme",
    appUserId: "app-1",
  });
  expect(await connection.memberships.member("org-1", "user-1", signal)).toMatchObject({
    admin: true,
    teamIds: ["team-1"],
  });
  expect(await connection.access.teams!({ signal })).toEqual([
    { id: "team-1", name: "Engineering", key: "ENG" },
  ]);
  expect(await connection.hootIssues.status(scope, "ENG-1", signal)).toMatchObject({
    id: "issue-1",
    delegated: true,
  });
  expect(await connection.findingIssues.openTitles(["team-1"], signal)).toEqual([
    { identifier: "ENG-2", title: "Open finding", teamId: "team-1" },
  ]);
  expect(
    await connection.fileFindingIssue({
      key: "finding-1",
      relatedIssueId: "related-1",
      title: "Finding",
      description: "Body",
    }),
  ).toMatchObject({ identifier: "ENG-3" });
  expect(Object.keys(ledger.usage().callers).sort()).toEqual([
    "auth",
    "finding-groups",
    "finding-issue",
    "hoot",
    "task-access",
  ]);
});

test("a refresh shared with the old auth spends the refresh token once", async () => {
  const { db, secretsDir } = await stored(0);
  const refreshes: string[] = [];
  const linear = fakeLinear(refreshes);
  const env = { LINEAR_CLIENT_ID: "client-1", LINEAR_CLIENT_SECRET: "secret-1" };
  const connection = await openLinearConnection({ db, secretsDir, env, fetch: linear.fetch });
  const old = await createLinearAuth({
    db,
    secretsDir,
    clientId: "client-1",
    clientSecret: "secret-1",
    fetch: linear.fetch,
  });
  const signal = new AbortController().signal;
  const [installation, token] = await Promise.all([
    connection!.memberships.installation(signal),
    old.ensureFresh(),
  ]);
  expect(installation.name).toBe("Acme");
  expect(token).toBe("access-2");
  expect(refreshes).toEqual(["refresh-1"]);
});
