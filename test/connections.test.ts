import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  ConnectionError,
  ConnectionsDisabledError,
  ConnectionUnavailableError,
  openConnections,
  type ConnectionOwner,
  type ConnectionSecret,
  type Connections,
} from "../src/connections";
import { openPawsStore, type Db } from "../src/db";
import { ulid } from "../src/core";
import { handleConnectionsSettingsRequest } from "../src/settings";
import { tempHome } from "./helpers";
import { sqlRows, tempStore } from "./pglite";

const SENTINEL = "sk-SENTINEL-7f3c91d2";
const REFRESH_SENTINEL = "rt-SENTINEL-0b44e1aa";
const ENDPOINT = "https://mcp.sentry.example/mcp";
const ORIGIN = "https://mcp.sentry.example";
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

type World = {
  db: Db;
  secretsDir: string;
  w1: string;
  w2: string;
  maya: string;
  leo: string;
  flag: { on: boolean };
  open(now?: () => number): Connections;
};

async function world(): Promise<World> {
  const { db, close } = await tempStore();
  cleanup.push(close);
  return seedWorld(db, join(tempHome(), "secrets"));
}

async function seedWorld(db: Db, secretsDir: string): Promise<World> {
  const at = Date.now();
  const [w1, w2, maya, leo] = [ulid(), ulid(), ulid(), ulid()];
  await db.run(function* (q) {
    for (const [id, org] of [
      [w1, `org-${w1}`],
      [w2, `org-${w2}`],
    ])
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: id!, linearOrganizationId: org!, name: "Acme", createdAt: at }),
      );
    for (const [id, name] of [
      [maya, "Maya"],
      [leo, "Leo"],
    ])
      yield* q.exec(
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id: id!, linearUserId: `lin-${id}`, name: name!, email: `${name}@acme.test` }),
      );
    for (const [workspaceId, userId] of [
      [w1, maya],
      [w1, leo],
      [w2, maya],
    ])
      yield* q.exec(
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: workspaceId!,
          userId: userId!,
          role: "member",
          source: "manual",
          active: 1,
          checkedAt: at,
        }),
      );
  });
  const flag = { on: true };
  return {
    db,
    secretsDir,
    w1,
    w2,
    maya,
    leo,
    flag,
    open: (now) =>
      openConnections({
        db,
        secretsDir,
        enabled: async () => flag.on,
        ...(now === undefined ? {} : { now }),
      }),
  };
}

const secret = (accessToken = SENTINEL, extra: Partial<ConnectionSecret> = {}) => ({
  accessToken,
  refreshToken: REFRESH_SENTINEL,
  expiresAt: null,
  ...extra,
});

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

function leaks(value: unknown): boolean {
  const seen = (item: unknown): string =>
    item instanceof Error
      ? `${item.name} ${item.message} ${item.stack ?? ""} ${seen(item.cause)}`
      : JSON.stringify(item ?? null);
  const text = seen(value);
  return text.includes(SENTINEL) || text.includes(REFRESH_SENTINEL) || text.includes("SENTINEL");
}

describe("connections", () => {
  test("two workspaces named Acme and two members on one provider cannot read or replace each other's credentials", async () => {
    const w = await world();
    const c = w.open();
    const mayaW1: ConnectionOwner = { workspaceId: w.w1, memberId: w.maya };
    const leoW1: ConnectionOwner = { workspaceId: w.w1, memberId: w.leo };
    const mayaW2: ConnectionOwner = { workspaceId: w.w2, memberId: w.maya };
    const shared1: ConnectionOwner = { workspaceId: w.w1, memberId: null };
    const shared2: ConnectionOwner = { workspaceId: w.w2, memberId: null };
    const base = { provider: "sentry", endpoint: ENDPOINT, actorId: null };
    const maya = await c.connect(mayaW1, {
      ...base,
      identityKind: "personal_grant",
      secret: secret("maya-token"),
    });
    const leo = await c.connect(leoW1, {
      ...base,
      identityKind: "personal_grant",
      secret: secret("leo-token"),
    });
    const mayaElsewhere = await c.connect(mayaW2, {
      ...base,
      identityKind: "personal_grant",
      secret: secret("maya-w2-token"),
    });
    const team1 = await c.connect(shared1, {
      ...base,
      identityKind: "app_installation",
      externalInstallationId: "inst-1",
      secret: secret("team-1-token"),
    });
    const team2 = await c.connect(shared2, {
      ...base,
      identityKind: "app_installation",
      externalInstallationId: "inst-1",
      secret: secret("team-2-token"),
    });

    const token = async (owner: ConnectionOwner, id: string) => {
      const read = await c.read(owner, id, ORIGIN);
      return read.kind === "secret" ? read.accessToken : null;
    };
    expect(await token(mayaW1, maya.id)).toBe("maya-token");
    expect(await token(leoW1, leo.id)).toBe("leo-token");
    expect(await token(mayaW2, mayaElsewhere.id)).toBe("maya-w2-token");
    expect(await token(shared1, team1.id)).toBe("team-1-token");
    expect(await token(shared2, team2.id)).toBe("team-2-token");

    const foreign: Array<[ConnectionOwner, string]> = [
      [leoW1, maya.id],
      [mayaW1, leo.id],
      [mayaW2, maya.id],
      [mayaW1, mayaElsewhere.id],
      [shared1, maya.id],
      [mayaW1, team1.id],
      [shared2, team1.id],
      [shared1, team2.id],
    ];
    for (const [owner, id] of foreign) {
      for (const attempt of [
        () => c.read(owner, id, ORIGIN),
        () => c.get(owner, id),
        () => c.rotate(owner, id, 1, secret("stolen"), null),
        () => c.disconnect(owner, id, null),
        () => c.revoke(owner, id, null),
        () => c.moveEndpoint(owner, id, 1, "https://attacker.example/mcp", null),
        () => c.refresh(owner, id, async () => secret("stolen")),
      ]) {
        const error = await rejection(attempt());
        expect(error).toBeInstanceOf(ConnectionError);
        expect((error as ConnectionError).status).toBe(404);
      }
    }
    expect((await c.list(leoW1)).map((row) => row.id)).toEqual([leo.id]);
    expect((await c.list(shared2)).map((row) => row.id)).toEqual([team2.id]);
    expect(await token(mayaW1, maya.id)).toBe("maya-token");
    expect(await token(shared1, team1.id)).toBe("team-1-token");

    const wrongOwner = await rejection(
      c.connect(shared1, { ...base, identityKind: "personal_grant", secret: secret() }),
    );
    expect(wrongOwner.message).toBe("A personal grant belongs to one member.");
    const notMember = await rejection(
      c.connect(
        { workspaceId: w.w2, memberId: w.leo },
        { ...base, identityKind: "personal_grant", secret: secret() },
      ),
    );
    expect(notMember).toBeInstanceOf(ConnectionError);
    expect((notMember as ConnectionError).status).toBe(404);
    const duplicate = await rejection(
      c.connect(mayaW1, { ...base, identityKind: "personal_grant", secret: secret() }),
    );
    expect(duplicate.message).toBe(
      "A connection for this provider already exists. Rotate or disconnect it first.",
    );
    expect((duplicate as ConnectionError).status).toBe(409);
    expect(leaks(duplicate)).toBe(false);
  });

  test("a disconnect during a refresh wins and the grant stays gone", async () => {
    const w = await world();
    const c = w.open();
    const owner = { workspaceId: w.w1, memberId: w.maya };
    const grant = await c.connect(owner, {
      provider: "sentry",
      identityKind: "personal_grant",
      endpoint: ENDPOINT,
      secret: secret(),
      actorId: w.maya,
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const refreshing = rejection(
      c.refresh(owner, grant.id, async () => {
        entered();
        await held;
        return secret("refreshed-token");
      }),
    );
    await started;
    const disconnected = await c.disconnect(owner, grant.id, w.maya);
    expect(disconnected.state).toBe("disconnected");
    release();
    const error = await refreshing;
    expect(error).toBeInstanceOf(ConnectionUnavailableError);
    expect((error as ConnectionUnavailableError).reason).toBe("disconnected");
    expect((await c.get(owner, grant.id)).state).toBe("disconnected");
    expect(await sqlRows(w.db, "SELECT * FROM connection_secret")).toEqual([]);
    expect((await rejection(c.read(owner, grant.id, ORIGIN))).message).toBe(
      "The connection was disconnected.",
    );
    expect(
      await rejection(c.rotate(owner, grant.id, disconnected.revision, secret(), null)),
    ).toBeInstanceOf(ConnectionError);
    const again = await c.disconnect(owner, grant.id, w.maya);
    expect(again.state).toBe("disconnected");
    expect(again.revision).toBe(disconnected.revision);
    const revoked = await c.revoke(owner, grant.id, w.maya);
    expect(revoked.state).toBe("revoked");
    expect(revoked.revision).toBe(disconnected.revision + 1);
    expect((await c.revoke(owner, grant.id, w.maya)).revision).toBe(revoked.revision);
    expect((await c.disconnect(owner, grant.id, w.maya)).state).toBe("revoked");
  });

  test("concurrent refreshes call the provider once and rotation invalidates another process's cache", async () => {
    const w = await world();
    const a = w.open();
    const b = w.open();
    const owner = { workspaceId: w.w1, memberId: null };
    const key = await a.connect(owner, {
      provider: "datadog",
      identityKind: "app_installation",
      endpoint: "https://api.datadog.example",
      externalInstallationId: "dd-1",
      secret: secret("first-token"),
      actorId: null,
    });
    const origin = "https://api.datadog.example";
    const token = async (c: Connections) => {
      const read = await c.read(owner, key.id, origin);
      return read.kind === "secret" ? read.accessToken : null;
    };
    expect(await token(a)).toBe("first-token");
    expect(await token(b)).toBe("first-token");

    const rotated = await b.rotate(owner, key.id, key.revision, secret("second-token"), null);
    expect(rotated.revision).toBe(key.revision + 1);
    expect(await token(a)).toBe("second-token");
    const stale = await rejection(a.rotate(owner, key.id, key.revision, secret("stale"), null));
    expect(stale.message).toBe("The connection changed. Reload and try again.");
    expect(await token(a)).toBe("second-token");

    let calls = 0;
    const exchange = async (current: ConnectionSecret) => {
      calls += 1;
      expect(current.refreshToken).toBe(REFRESH_SENTINEL);
      return secret("third-token", { refreshToken: "rt-next" });
    };
    const [one, two] = await Promise.all([
      a.refresh(owner, key.id, exchange),
      b.refresh(owner, key.id, exchange),
    ]);
    expect(calls).toBe(1);
    expect(one.kind === "secret" && one.accessToken).toBe("third-token");
    expect(two.kind === "secret" && two.accessToken).toBe("third-token");
    expect(await token(a)).toBe("third-token");
    expect(await token(b)).toBe("third-token");
  });

  test("revoked and expired grants fail closed, and a moved origin discards the secret", async () => {
    let clock = 1_000_000;
    const w = await world();
    const c = w.open(() => clock);
    const owner = { workspaceId: w.w1, memberId: w.leo };
    const grant = await c.connect(owner, {
      provider: "github",
      identityKind: "personal_grant",
      endpoint: ENDPOINT,
      secret: secret(SENTINEL, { expiresAt: clock + 60_000 }),
      actorId: w.leo,
    });
    expect((await c.read(owner, grant.id, ORIGIN)).kind).toBe("secret");
    expect(await rejection(c.read(owner, grant.id, "https://other.example"))).toBeInstanceOf(
      ConnectionError,
    );
    clock += 60_000;
    const expired = await rejection(c.read(owner, grant.id, ORIGIN));
    expect((expired as ConnectionUnavailableError).reason).toBe("expired");
    expect((await c.get(owner, grant.id)).state).toBe("expired");
    expect((await c.get(owner, grant.id)).failure).toBe(
      "The credential expired. Refresh or reconnect it.",
    );

    const renewed = await c.refresh(owner, grant.id, async () =>
      secret("renewed", { expiresAt: clock + 60_000 }),
    );
    expect(renewed.kind === "secret" && renewed.accessToken).toBe("renewed");
    expect((await c.get(owner, grant.id)).state).toBe("active");

    const failing = await rejection(
      c.refresh(owner, grant.id, async () => {
        throw new Error(`provider said ${SENTINEL}`);
      }),
    );
    expect((failing as ConnectionUnavailableError).reason).toBe("refresh_failed");
    expect(leaks(failing)).toBe(false);
    expect((await c.get(owner, grant.id)).health).toBe("failing");

    const current = await c.get(owner, grant.id);
    const moved = await c.moveEndpoint(
      owner,
      grant.id,
      current.revision,
      "https://moved.example/mcp",
      w.leo,
    );
    expect(moved.state).toBe("needs_secret");
    expect(moved.failure).toBe(
      "The endpoint moved to another origin, so Paws discarded the credential.",
    );
    expect(await sqlRows(w.db, "SELECT * FROM connection_secret")).toEqual([]);
    expect(
      (
        (await rejection(
          c.read(owner, grant.id, "https://moved.example"),
        )) as ConnectionUnavailableError
      ).reason,
    ).toBe("needs_secret");
    const back = await c.rotate(owner, grant.id, moved.revision, secret("fresh"), w.leo);
    expect(back.state).toBe("active");
    const read = await c.read(owner, grant.id, "https://moved.example");
    expect(read.kind === "secret" && read.accessToken).toBe("fresh");
    const samePlace = await c.moveEndpoint(
      owner,
      grant.id,
      back.revision,
      "https://moved.example/v2/mcp",
      w.leo,
    );
    expect(samePlace.state).toBe("active");

    const revoked = await c.revoke(owner, grant.id, null);
    expect(revoked.state).toBe("revoked");
    expect(
      (
        (await rejection(
          c.read(owner, grant.id, "https://moved.example"),
        )) as ConnectionUnavailableError
      ).reason,
    ).toBe("revoked");
    let called = false;
    const refused = await rejection(
      c.refresh(owner, grant.id, async () => {
        called = true;
        return secret();
      }),
    );
    expect(called).toBe(false);
    expect((refused as ConnectionUnavailableError).reason).toBe("revoked");
    expect(
      await rejection(c.rotate(owner, grant.id, revoked.revision, secret(), null)),
    ).toBeInstanceOf(ConnectionError);
  });

  test("an existing installation is stored as a reference with no secret copy", async () => {
    const w = await world();
    const c = w.open();
    const owner = { workspaceId: w.w1, memberId: null };
    const linear = await c.reference(owner, {
      source: "linear",
      externalInstallationId: "org-acme",
      endpoint: "https://api.linear.app/graphql",
      actorId: null,
    });
    expect(await c.read(owner, linear.id, "https://api.linear.app")).toEqual({
      kind: "reference",
      id: linear.id,
      revision: linear.revision,
      source: "linear",
    });
    expect(await sqlRows(w.db, "SELECT * FROM connection_secret")).toEqual([]);
    expect(await sqlRows(w.db, "SELECT name FROM secret")).toEqual([]);
    expect(
      await rejection(c.rotate(owner, linear.id, linear.revision, secret(), null)),
    ).toBeInstanceOf(ConnectionError);
    const personal = await rejection(
      c.reference(
        { workspaceId: w.w1, memberId: w.maya },
        {
          source: "slack",
          externalInstallationId: "T1",
          endpoint: "https://slack.com/api",
          actorId: null,
        },
      ),
    );
    expect(personal).toBeInstanceOf(ConnectionError);
  });

  test("a federated workload identity is shared, stores no secret and stays bound to its origin", async () => {
    const w = await world();
    const c = w.open();
    const owner = { workspaceId: w.w1, memberId: null };
    const input = {
      provider: "datadog",
      source: "aws" as const,
      endpoint: "https://api.datadoghq.eu",
      actorId: null,
    };
    const federated = await c.federate(owner, input);
    expect(federated).toMatchObject({ identityKind: "workload_identity", owner: "workspace" });
    expect(await c.read(owner, federated.id, "https://api.datadoghq.eu")).toEqual({
      kind: "federated",
      id: federated.id,
      revision: federated.revision,
      origin: "https://api.datadoghq.eu",
      source: "aws",
    });
    expect(await sqlRows(w.db, "SELECT * FROM connection_secret")).toEqual([]);
    expect(
      (await rejection(c.read(owner, federated.id, "https://api.datadoghq.com"))).message,
    ).toBe("The credential is bound to another origin.");
    expect(await rejection(c.federate(owner, input))).toBeInstanceOf(ConnectionError);
    expect(
      await rejection(c.rotate(owner, federated.id, federated.revision, secret(), null)),
    ).toBeInstanceOf(ConnectionError);
    expect(
      await rejection(c.federate({ workspaceId: w.w1, memberId: w.maya }, input)),
    ).toBeInstanceOf(ConnectionError);
    expect(
      await rejection(
        c.connect(owner, {
          provider: "other",
          identityKind: "workload_identity",
          endpoint: "https://api.datadoghq.eu",
          secret: secret(),
          actorId: null,
        }),
      ),
    ).toBeInstanceOf(ConnectionError);
    await c.disconnect(owner, federated.id, null);
    expect(await rejection(c.read(owner, federated.id, "https://api.datadoghq.eu"))).toBeInstanceOf(
      ConnectionUnavailableError,
    );
    w.flag.on = false;
    expect(await rejection(c.federate(owner, input))).toBeInstanceOf(ConnectionsDisabledError);
  });

  test("no view, error, audit row or stored row carries the secret", async () => {
    const w = await world();
    const c = w.open();
    const owner = { workspaceId: w.w1, memberId: w.maya };
    const grant = await c.connect(owner, {
      provider: "sentry",
      identityKind: "personal_grant",
      endpoint: ENDPOINT,
      secret: secret(),
      actorId: w.maya,
    });
    const views: unknown[] = [grant, await c.list(owner), await c.get(owner, grant.id)];
    views.push(await c.rotate(owner, grant.id, grant.revision, secret(`${SENTINEL}-2`), w.maya));
    const errors = [
      await rejection(
        c.connect(owner, {
          provider: "sentry",
          identityKind: "personal_grant",
          endpoint: `https://mcp.example/?key=${SENTINEL}`,
          secret: secret(),
          actorId: null,
        }),
      ),
      await rejection(
        c.connect(owner, {
          provider: "sentry",
          identityKind: "personal_grant",
          endpoint: `https://user:${SENTINEL}@mcp.example/`,
          secret: secret(),
          actorId: null,
        }),
      ),
      await rejection(
        c.refresh(owner, grant.id, async () => {
          throw new Error(SENTINEL);
        }),
      ),
      await rejection(c.read(owner, grant.id, "https://elsewhere.example")),
    ];
    views.push(await c.disconnect(owner, grant.id, w.maya));
    for (const value of [...views, ...errors]) expect(leaks(value)).toBe(false);
    const audit = await sqlRows(
      w.db,
      "SELECT action, subject FROM workspace_access_audit WHERE action LIKE 'connection.%' ORDER BY id",
    );
    expect(audit.map((row) => row.action)).toEqual([
      "connection.connect",
      "connection.rotate",
      "connection.disconnect",
    ]);
    expect(leaks(audit)).toBe(false);
    expect(leaks(await sqlRows(w.db, "SELECT * FROM connection"))).toBe(false);
    expect(leaks(await sqlRows(w.db, "SELECT * FROM job"))).toBe(false);
  });

  test("with the switch off nothing is listed, read or refreshed", async () => {
    const w = await world();
    const c = w.open();
    const owner = { workspaceId: w.w1, memberId: w.maya };
    const grant = await c.connect(owner, {
      provider: "sentry",
      identityKind: "personal_grant",
      endpoint: ENDPOINT,
      secret: secret(),
      actorId: null,
    });
    w.flag.on = false;
    let called = false;
    for (const attempt of [
      c.list(owner),
      c.read(owner, grant.id, ORIGIN),
      c.refresh(owner, grant.id, async () => {
        called = true;
        return secret();
      }),
      c.reportHealth(owner, grant.id, grant.revision, "ok"),
      c.connect(owner, {
        provider: "datadog",
        identityKind: "personal_grant",
        endpoint: ENDPOINT,
        secret: secret(),
        actorId: null,
      }),
    ])
      expect(await rejection(attempt)).toBeInstanceOf(ConnectionsDisabledError);
    expect(called).toBe(false);
    const response = await handleConnectionsSettingsRequest(
      new Request("http://127.0.0.1/api/settings/connections"),
      { connections: c, workspaceId: w.w1, csrfToken: "csrf", role: "member", userId: w.maya },
    );
    expect(response?.status).toBe(404);
    w.flag.on = true;
    expect((await c.get(owner, grant.id)).state).toBe("active");
  });

  test("a restarted process reads the connection back from the database", async () => {
    const pgliteDir = join(tempHome(), "pglite");
    const secretsDir = join(tempHome(), "secrets");
    const first = await openPawsStore({ url: null, pgliteDir });
    const w = await seedWorld(first.store, secretsDir);
    const owner = { workspaceId: w.w1, memberId: null };
    const key = await w.open().connect(owner, {
      provider: "anthropic",
      identityKind: "provider_key",
      endpoint: "https://api.anthropic.com",
      secret: { accessToken: SENTINEL, refreshToken: null, expiresAt: null },
      actorId: null,
    });
    await first.close();
    const second = await openPawsStore({ url: null, pgliteDir });
    try {
      const c = openConnections({ db: second.store, secretsDir, enabled: async () => true });
      const read = await c.read(owner, key.id, "https://api.anthropic.com");
      expect(read.kind === "secret" && read.accessToken).toBe(SENTINEL);
      const refused = await rejection(c.refresh(owner, key.id, async () => secret()));
      expect((refused as ConnectionUnavailableError).reason).toBe("refresh_failed");
      expect((await c.get(owner, key.id)).health).toBe("unknown");
    } finally {
      await second.close();
    }
  });

  test("the settings route shows state only and lets members disconnect only their own grants", async () => {
    const w = await world();
    const c = w.open();
    const shared = await c.connect(
      { workspaceId: w.w1, memberId: null },
      {
        provider: "sentry",
        identityKind: "app_installation",
        endpoint: ENDPOINT,
        externalInstallationId: "inst-1",
        secret: secret(),
        actorId: null,
      },
    );
    const mine = await c.connect(
      { workspaceId: w.w1, memberId: w.maya },
      {
        provider: "sentry",
        identityKind: "personal_grant",
        endpoint: ENDPOINT,
        secret: secret(),
        actorId: null,
      },
    );
    const leos = await c.connect(
      { workspaceId: w.w1, memberId: w.leo },
      {
        provider: "sentry",
        identityKind: "personal_grant",
        endpoint: ENDPOINT,
        secret: secret(),
        actorId: null,
      },
    );
    const call = (path: string, method = "GET", role = "member") =>
      handleConnectionsSettingsRequest(
        new Request(`http://127.0.0.1${path}`, {
          method,
          headers: { "x-paws-csrf": "csrf" },
        }),
        { connections: c, workspaceId: w.w1, csrfToken: "csrf", role, userId: w.maya },
      );
    const listed = await call("/api/settings/connections");
    const body = (await listed!.json()) as {
      workspace: { id: string }[];
      personal: { id: string }[];
    };
    expect(leaks(body)).toBe(false);
    expect(body.workspace.map((row) => row.id)).toEqual([shared.id]);
    expect(body.personal.map((row) => row.id)).toEqual([mine.id]);
    expect(Object.keys(body.personal[0]!).sort()).toEqual(
      [
        "endpoint",
        "expiresAt",
        "externalInstallationId",
        "failure",
        "health",
        "id",
        "identityKind",
        "owner",
        "provider",
        "revision",
        "state",
      ].sort(),
    );
    expect((await call(`/api/settings/connections/${leos.id}`))!.status).toBe(404);
    expect((await call(`/api/settings/connections/${leos.id}`, "DELETE"))!.status).toBe(404);
    expect((await call(`/api/settings/connections/${shared.id}`, "DELETE"))!.status).toBe(403);
    const own = await call(`/api/settings/connections/${mine.id}`, "DELETE");
    expect(((await own!.json()) as { state: string }).state).toBe("disconnected");
    const admin = await call(`/api/settings/connections/${shared.id}`, "DELETE", "admin");
    expect(((await admin!.json()) as { state: string }).state).toBe("disconnected");
    expect((await c.get({ workspaceId: w.w1, memberId: w.leo }, leos.id)).state).toBe("active");
  });
});
