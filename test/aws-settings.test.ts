import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import {
  fakeAwsApi,
  openAwsSessions,
  type AwsConnectionConfig,
  type AwsSessions,
} from "../src/aws-connection";
import { useSettingsStore, writeExperimentalSettings, readConnectionsGate } from "../src/config";
import { openConnections } from "../src/connections";
import { ulid } from "../src/core";
import { handleAwsSettingsRequest, handleConnectionsSettingsRequest } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const ORIGIN = "http://127.0.0.1:8787";
const ACCOUNT = "222233334444";
const ROLE = `arn:aws:iam::${ACCOUNT}:role/paws/readers/PawsCloudWatchRead`;
const REGION = "eu-west-1";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Reply = { status: number; body: Record<string, unknown> };

async function world() {
  const home = tempHome();
  const { db, close } = await tempStore();
  const saved = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => saved.release());
  await writeExperimentalSettings(home, { connections: true });
  const workspaceId = ulid();
  const adminId = ulid();
  await db.run(function* (q) {
    yield* q.exec(
      q.orm.insert(q.t.workspaceUser).values({
        id: adminId,
        linearUserId: `lin-${adminId}`,
        name: "Admin",
        email: "admin@acme.test",
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspace).values({
        id: workspaceId,
        linearOrganizationId: `org-${workspaceId}`,
        name: "Acme",
        createdAt: Date.now(),
      }),
    );
  });
  const connections = openConnections({
    db,
    secretsDir: join(home, "secrets"),
    enabled: async () => (await readConnectionsGate(home)).enabled,
  });
  const forgotten: string[] = [];
  const state: { sessions: AwsSessions | null; fake: ReturnType<typeof fakeAwsApi> | null } = {
    sessions: null,
    fake: null,
  };
  const options = (role = "admin") => ({
    home,
    db,
    connections,
    workspaceId,
    csrfToken: "csrf",
    role,
    userId: adminId,
    sessions: {
      use: (...args: Parameters<AwsSessions["use"]>) => state.sessions!.use(...args),
      forget: (id: string) => {
        forgotten.push(id);
        state.sessions?.forget(id);
      },
    } as AwsSessions,
  });
  const call = async (method: string, path: string, body?: unknown, role?: string) => {
    const response = (await handleAwsSettingsRequest(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      options(role),
    ))!;
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  async function setup(accountId = ACCOUNT, roleArn = ROLE) {
    const issued = await call("POST", "/api/settings/aws/setup");
    expect(issued.status).toBe(200);
    const externalId = issued.body.externalId as string;
    state.fake = fakeAwsApi({ accountId, roleArn, externalId });
    state.sessions = openAwsSessions({ api: state.fake.api });
    return issued;
  }
  const connect = (extra: object = {}): Promise<Reply> =>
    call("POST", "/api/settings/aws", {
      roleArn: ROLE,
      accountId: ACCOUNT,
      region: REGION,
      logGroups: ["/aws/lambda/checkout"],
      namespaces: [],
      ...extra,
    });
  return { db, home, workspaceId, connections, forgotten, state, call, setup, connect, options };
}

test("an admin gets an external ID and template, connects a role with a path, and disconnects", async () => {
  const w = await world();
  const issued = await w.setup();
  const externalId = issued.body.externalId as string;
  expect(externalId).toMatch(/^paws-[0-9a-f]{32}$/);
  expect(JSON.stringify(issued.body.template)).toContain("TrustedPrincipalArn");
  expect((await w.call("POST", "/api/settings/aws/setup")).body.externalId).toBe(externalId);

  const connected = await w.connect();
  expect(connected.status).toBe(201);
  expect(connected.body).toMatchObject({
    provider: "aws",
    state: "active",
    externalInstallationId: ACCOUNT,
    endpoint: `https://sts.${REGION}.amazonaws.com`,
    binding: { roleArn: ROLE, accountId: ACCOUNT, region: REGION },
  });
  expect(JSON.stringify(connected.body)).not.toContain(externalId);
  expect(w.state.fake!.calls.map((call) => call.operation)).toEqual([
    "sts:AssumeRole",
    "sts:GetCallerIdentity",
  ]);
  expect(w.forgotten).toEqual([`setup-${w.workspaceId}`]);

  const listed = await w.call("GET", "/api/settings/aws");
  expect(listed.body.externalId).toBeNull();
  expect((listed.body.connections as unknown[]).length).toBe(1);

  const id = connected.body.id as string;
  const key = { workspaceId: w.workspaceId, connectionId: id, revision: 1 };
  const config: AwsConnectionConfig = {
    roleArn: ROLE,
    accountId: ACCOUNT,
    region: REGION,
    externalId,
    logGroups: ["/aws/lambda/checkout"],
    namespaces: [],
  };
  const sessions = w.options().sessions;
  await sessions.use(key, config, async () => undefined);
  await sessions.use(key, config, async () => undefined);
  expect(w.state.fake!.calls.length).toBe(4);

  const gone = await w.call("DELETE", `/api/settings/aws/${id}`);
  expect(gone.status).toBe(200);
  expect(gone.body.state).toBe("disconnected");
  expect(w.forgotten.at(-1)).toBe(id);
  await sessions.use(key, config, async () => undefined);
  expect(w.state.fake!.calls.length).toBe(6);
  expect(((await w.call("GET", "/api/settings/aws")).body.connections as unknown[]).length).toBe(1);
});

test("a role in another account or answering as another account is refused and nothing is stored", async () => {
  const w = await world();
  await w.setup("999988887777");
  const wrongArn = await w.connect({
    roleArn: "arn:aws:iam::999988887777:role/PawsCloudWatchRead",
  });
  expect(wrongArn.status).toBe(400);
  expect(wrongArn.body.error).toBe("The role belongs to another account.");

  await w.setup();
  w.state.fake!.state.answerAs = "999988887777";
  const answered = await w.connect();
  expect(answered.status).toBe(422);
  expect(answered.body.error).toBe("The role answered as another account or role.");
  expect(await w.connections.list({ workspaceId: w.workspaceId, memberId: null })).toEqual([]);
  expect(w.forgotten).toEqual([`setup-${w.workspaceId}`]);
});

test("connecting the same account twice asks to disconnect first, then works after disconnect", async () => {
  const w = await world();
  await w.setup();
  const first = await w.connect();
  expect(first.status).toBe(201);
  await w.setup();
  const calls = w.state.fake!.calls.length;
  const again = await w.connect();
  expect(again.status).toBe(409);
  expect(w.state.fake!.calls.length).toBe(calls);

  const response = await handleConnectionsSettingsRequest(
    new Request(`${ORIGIN}/api/settings/connections/${first.body.id}`, {
      method: "DELETE",
      headers: { "x-paws-csrf": "csrf" },
    }),
    {
      connections: w.connections,
      workspaceId: w.workspaceId,
      csrfToken: "csrf",
      disconnected: (view) => w.forgotten.push(view.id),
    },
  );
  expect(response?.status).toBe(200);
  expect(w.forgotten.at(-1)).toBe(first.body.id as string);
  expect((await w.connect()).status).toBe(201);
});

test("connect needs setup, an admin, the CSRF token and the experiment", async () => {
  const w = await world();
  expect((await w.connect()).status).toBe(409);
  expect((await w.call("POST", "/api/settings/aws/setup", undefined, "member")).status).toBe(403);
  const forged = await handleAwsSettingsRequest(
    new Request(`${ORIGIN}/api/settings/aws/setup`, { method: "POST" }),
    w.options(),
  );
  expect(forged?.status).toBe(403);
  await writeExperimentalSettings(w.home, { connections: false });
  expect((await w.call("GET", "/api/settings/aws")).status).toBe(404);
});
