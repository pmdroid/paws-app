import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { hootIssueOwnerSteps } from "../db";
import { tempStore } from "../../test/pglite";
import { createHootIssueTracker, followUpSessionOwner, type TrackerAdapter } from "../linear";
import {
  createHootIntegration,
  HOOT_CONNECTION_PATH,
  HOOT_ISSUES_PATH,
  loadHootIntegration,
  routeHootIntegration,
} from "./hoot-integration";

const token = "a".repeat(64);
const organizationId = "10000000-0000-4000-8000-000000000001";
const teamId = "10000000-0000-4000-8000-000000000002";
const projectId = "10000000-0000-4000-8000-000000000003";
const ownerId = "10000000-0000-4000-8000-000000000004";
const appId = "10000000-0000-4000-8000-000000000005";
const scope = { organizationId, teamId, projectId };
const env = {
  PAWS_HOOT_TOKEN_SHA256: "de150b3758af859b55b81dfb7c1989371058a4f85dc30d4da6d80323d3c51c45",
  PAWS_HOOT_ORGANIZATION_ID: organizationId,
  PAWS_HOOT_TEAM_ID: teamId,
  PAWS_HOOT_PROJECT_ID: projectId,
  PAWS_HOOT_OWNER_ID: ownerId,
};
const config = loadHootIntegration(env)!;

let store: Awaited<ReturnType<typeof tempStore>>;
beforeAll(async () => {
  store = await tempStore();
});
afterAll(async () => {
  await store?.close();
});

function request(
  path: string,
  { method = "GET", auth = token, body }: { method?: string; auth?: string; body?: unknown } = {},
) {
  return new Request(`https://paws.test${path}`, {
    method,
    headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const body = (request_id: string) => ({
  request_id,
  title: "Demo work",
  description: "Test only.",
});

function fake() {
  const calls: { name: string; args?: Record<string, unknown> }[] = [];
  const organization = { id: organizationId };
  const viewer = { id: appId, app: true, organization };
  let issue: Record<string, unknown> | null = null;
  let lostReply = false;
  const tracker = createHootIssueTracker({
    async query(document, args) {
      const name = document.split("(")[0]!.split(" ")[1]!;
      calls.push({ name, ...(args && { args }) });
      switch (name) {
        case "HootIssueDestination":
          return { viewer, projects: { nodes: [{ id: projectId }] } };
        case "AgentIssueExisting":
        case "HootIssueStatus":
          // Deliberately ignore the filter, proving the adapter rechecks scope locally.
          return { viewer, issues: { nodes: issue ? [issue] : [] } };
        case "AgentIssueCreate": {
          const value = args?.input as Record<string, string>;
          issue = {
            id: value.id,
            identifier: "DEMO-42",
            url: "https://linear.app/example/issue/DEMO-42/demo-work",
            team: { id: value.teamId },
            project: { id: value.projectId },
            delegate: { id: value.delegateId },
            state: { type: "unstarted" },
          };
          if (lostReply) throw new Error("private provider detail");
          return { issueCreate: { success: true, issue } };
        }
        default:
          throw new Error("Unexpected synthetic Linear operation.");
      }
    },
  });
  return {
    tracker,
    calls,
    organization,
    put(delta: Record<string, unknown>) {
      issue = { ...issue, ...delta };
    },
    loseCreateReply() {
      lostReply = true;
    },
  };
}

test("feature defaults off, partial config rejects, and browser credentials cannot authorize", async () => {
  expect(loadHootIntegration({})).toBeNull();
  expect(() =>
    loadHootIntegration({ PAWS_HOOT_TOKEN_SHA256: env.PAWS_HOOT_TOKEN_SHA256 }),
  ).toThrow();
  expect(() => loadHootIntegration({ ...env, PAWS_HOOT_TEAM_ID: "DEMO" })).toThrow();
  const { tracker, calls } = fake();
  const route = createHootIntegration({
    config,
    store: store.db,
    tracker,
    authorize: async () => true,
  });
  const off = await routeHootIntegration(request(HOOT_CONNECTION_PATH), undefined);
  expect(off?.status).toBe(404);
  const http = new Request(`http://paws.test${HOOT_CONNECTION_PATH}`);
  expect((await route(http)).status).toBe(400);
  const browser = new Request(`https://paws.test${HOOT_CONNECTION_PATH}`, {
    headers: { cookie: "paws_session=not-a-bearer" },
  });
  expect((await route(browser)).status).toBe(401);
  expect((await route(request(HOOT_CONNECTION_PATH, { auth: "b".repeat(64) }))).status).toBe(401);
  expect(routeHootIntegration(request("/api/issues"), route)).toBeUndefined();
  expect(calls).toEqual([]);
});

test("a configured digest cannot move to another scope or sponsor", async () => {
  const { tracker, calls } = fake();
  const otherId = "10000000-0000-4000-8000-000000000006";
  let authorizations = 0;
  const authorize = async () => {
    authorizations++;
    return true;
  };
  for (const key of [
    "PAWS_HOOT_ORGANIZATION_ID",
    "PAWS_HOOT_TEAM_ID",
    "PAWS_HOOT_PROJECT_ID",
    "PAWS_HOOT_OWNER_ID",
  ] as const) {
    const moved = createHootIntegration({
      config: loadHootIntegration({ ...env, [key]: otherId }),
      store: store.db,
      tracker,
      authorize,
    });
    const connection = await moved(request(HOOT_CONNECTION_PATH));
    expect(connection.status).toBe(401);
    expect(connection.headers.get("cache-control")).toBe("no-store");
    expect(
      (
        await moved(
          request(HOOT_ISSUES_PATH, {
            method: "POST",
            body: body("3".repeat(64)),
          }),
        )
      ).status,
    ).toBe(401);
  }
  const unscoped = createHootIntegration({
    config: loadHootIntegration({
      ...env,
      PAWS_HOOT_TOKEN_SHA256: createHash("sha256").update(token).digest("hex"),
    }),
    store: store.db,
    tracker,
    authorize,
  });
  expect((await unscoped(request(HOOT_CONNECTION_PATH))).status).toBe(401);
  expect(authorizations).toBe(0);
  expect(calls).toEqual([]);
});

test("rotation accepts the new bearer on the same grant and rejects the old bearer", async () => {
  const { tracker, calls } = fake();
  const nextToken = "b".repeat(64);
  const route = createHootIntegration({
    config: loadHootIntegration({
      ...env,
      PAWS_HOOT_TOKEN_SHA256: "b4e52fa3c693cadfdad96f43d4bd494c08e3c98416162597c1178a748371a539",
    }),
    store: store.db,
    tracker,
    authorize: async () => true,
  });
  expect((await route(request(HOOT_CONNECTION_PATH))).status).toBe(401);
  expect(calls).toHaveLength(0);
  const current = await route(request(HOOT_CONNECTION_PATH, { auth: nextToken }));
  expect(current.status).toBe(200);
  expect(await current.json()).toEqual({ ok: true });
});

test("routes use verified destination, freshly authorized sponsor and no-store responses", async () => {
  const { tracker, calls, organization } = fake();
  let allowed = false;
  const route = createHootIntegration({
    config,
    store: store.db,
    tracker,
    authorize: async (requestedScope, sponsor) => {
      expect(requestedScope).toEqual(scope);
      expect(sponsor).toBe(ownerId);
      return allowed;
    },
  });
  expect((await route(request(HOOT_CONNECTION_PATH))).status).toBe(403);
  expect(calls).toEqual([]);
  allowed = true;
  const connection = await route(request(HOOT_CONNECTION_PATH));
  expect(connection.status).toBe(200);
  expect(await connection.json()).toEqual({ ok: true });
  expect(connection.headers.get("cache-control")).toBe("no-store");
  expect(calls[0]?.args).toEqual({
    filter: { id: { eq: projectId }, accessibleTeams: { some: { id: { eq: teamId } } } },
  });
  organization.id = "other-org";
  const denied = await route(request(HOOT_CONNECTION_PATH));
  expect(denied.status).toBe(503);
  expect(await denied.json()).toEqual({ error: "Paws could not verify or complete the request." });
});

test("same approved write yields one issue, records a scoped owner and rejects key reuse", async () => {
  const { tracker, calls, put } = fake();
  const route = createHootIntegration({
    config,
    store: store.db,
    tracker,
    authorize: async () => true,
  });
  const write = body("1".repeat(64));
  const submit = (payload: unknown) =>
    route(request(HOOT_ISSUES_PATH, { method: "POST", body: payload }));

  expect((await submit({ ...write, project_id: "injected" })).status).toBe(400);
  expect((await submit({ ...write, description: "invalid\0" })).status).toBe(400);
  expect((await submit({ ...write, request_id: "x" })).status).toBe(400);
  expect(calls).toHaveLength(0);
  const first = await submit(write);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({
    identifier: "DEMO-42",
    status: "delegated",
    url: "https://linear.app/example/issue/DEMO-42",
  });
  expect((await submit(write)).status).toBe(200);
  expect((await submit({ ...write, title: "Changed" })).status).toBe(409);
  const id = tracker.issueId(scope, write.request_id);
  const creates = calls.filter((call) => call.name === "AgentIssueCreate");
  expect(creates.map((call) => call.args)).toEqual([
    {
      input: {
        id,
        teamId,
        projectId,
        title: write.title,
        description: write.description,
        delegateId: appId,
      },
    },
  ]);
  expect(await store.db.run((q) => hootIssueOwnerSteps(q, { id, ...scope }))).toBe(ownerId);
  const trackerBrief: Pick<TrackerAdapter, "readBriefIssue"> = {
    readBriefIssue: async () => ({
      issue: {
        source: "linear",
        issueId: id,
        identifier: "DEMO-42",
        title: "Synthetic issue",
        description: null,
        acceptanceCriteria: null,
      },
      creatorId: appId,
      parent: null,
      projectOverview: "",
    }),
  };
  expect(
    await followUpSessionOwner(store.db, trackerBrief, id, organizationId, appId, undefined, scope),
  ).toBe(ownerId);
  expect(
    await followUpSessionOwner(store.db, trackerBrief, id, organizationId, appId, undefined, {
      ...scope,
      projectId: "different-project",
    }),
  ).toBeNull();

  put({ project: { id: "other-project" } });
  const lookup = await route(request(`${HOOT_ISSUES_PATH}/DEMO-42`));
  expect(lookup.status).toBe(404);
  expect((await submit(write)).status).toBe(503);
  expect(calls.filter((call) => call.name === "AgentIssueCreate")).toHaveLength(1);
});

test("a lost response reconciles the stable Linear UUID; native phase and safe links are projected", async () => {
  const { tracker, calls, put, loseCreateReply } = fake();
  const route = createHootIntegration({
    config,
    store: store.db,
    tracker,
    authorize: async () => true,
  });
  loseCreateReply();
  const write = body("2".repeat(64));
  const created = await route(request(HOOT_ISSUES_PATH, { method: "POST", body: write }));
  expect(created.status).toBe(200);
  expect(calls.filter((call) => call.name === "AgentIssueCreate")).toHaveLength(1);
  const id = tracker.issueId(scope, write.request_id);
  await store.db.transaction(function* (q) {
    const { linearSession, workItem } = q.t;
    yield* q.exec(
      q.orm.insert(linearSession).values({
        sessionId: "own",
        issueId: id,
        organizationId,
        teamId,
        createdAt: 1,
      }),
    );
    yield* q.exec(
      q.orm.insert(linearSession).values({
        sessionId: "foreign",
        issueId: id,
        organizationId: "foreign",
        teamId,
        createdAt: 2,
      }),
    );
    const fields = {
      delegationId: "synthetic",
      linearIssueId: id,
      linearIdentifier: "DEMO-42",
      linearProjectId: projectId,
      title: "Synthetic issue",
      branchName: "paws/demo",
      position: 0,
    };
    yield* q.exec(
      q.orm.insert(workItem).values([
        { ...fields, id: "own", sessionKey: "own", state: "verifying", createdAt: 1 },
        { ...fields, id: "foreign", sessionKey: "foreign", state: "merged", createdAt: 2 },
      ]),
    );
  });
  put({ url: "https://linear.app.attacker.test/example/issue/DEMO-42" });
  const found = await route(request(`${HOOT_ISSUES_PATH}/DEMO-42`));
  expect(await found.json()).toEqual({ identifier: "DEMO-42", status: "verifying", url: null });
  expect(found.headers.get("cache-control")).toBe("no-store");
  expect((await route(request(`${HOOT_ISSUES_PATH}/DEMO-2147483648`))).status).toBe(404);
  expect((await route(request(`${HOOT_ISSUES_PATH}/DEMO-42?project=other`))).status).toBe(400);
});
