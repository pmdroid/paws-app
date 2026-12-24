import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { loadDeploymentDefaults, useMemorySettings } from "../src/config";
import { agentCredentialAuth } from "../src/credentials";
import { accountRequirementState, readRequiredAccountsSteps, updateSetting } from "../src/db";
import { handleRequiredAccountsRequest, REQUIRED_ACCOUNTS_PATH } from "../src/settings";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed, seedCredential } from "./pglite-fixtures";

for (const [agent, path, type] of [
  ["claude", ".credentials.json", "subscription"],
  ["claude", ".claude/paws-oauth.json", "subscription"],
  ["codex", ".codex/auth.json", "subscription"],
  ["opencode", ".paws/opencode-google-ai-plan.json", "subscription"],
  ["claude", ".paws/api-key.json", "api_key"],
  ["codex", ".paws/api-key.json", "api_key"],
  ["opencode", ".paws/api-key.json", "api_key"],
] as const) {
  test(`${agent} ${path} against each personal account requirement`, () => {
    const account = { type: agentCredentialAuth([{ path }]), expired: false } as const;
    expect(account.type).toBe(type);
    for (const required of ["either", "api_key", "subscription"] as const) {
      const matches = required === type || required === "either";
      expect(accountRequirementState([], required)).toBe("missing");
      expect(accountRequirementState([account], required)).toBe(matches ? "ready" : "wrong_type");
      const expired = { ...account, expired: true };
      expect(accountRequirementState([expired], required)).toBe(matches ? "expired" : "wrong_type");
      expect(accountRequirementState([expired, account], required)).toBe(
        matches ? "ready" : "wrong_type",
      );
    }
  });
}

test("workspace admins can set requirements and see only active members and their states", async () => {
  const fixture = await startDashboardFixture({ agentSettings: true });
  const { db, origin } = fixture;
  const send = (
    body?: unknown,
    admin = true,
    token = admin ? fixture.adminCsrfToken : fixture.csrfToken,
  ) =>
    fetch(origin + REQUIRED_ACCOUNTS_PATH, {
      method: body ? "PUT" : "GET",
      headers: {
        origin,
        cookie: admin ? fixture.adminCookie : fixture.cookie,
        "x-paws-csrf": token,
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const change = { requirements: { codex: "subscription", claude: "api_key", opencode: "either" } };
  try {
    expect((await send(undefined, false)).status).toBe(403);
    expect((await send(change, false)).status).toBe(403);
    expect((await send(change, true, "invalid")).status).toBe(403);
    for (const requirements of [
      { unknown: "either" },
      { ["__proto__"]: "either" },
      { claude: "password" },
      { codex: { key: "invalid" } },
    ])
      expect((await send({ requirements })).status).toBe(400);
    expect(await (await send()).json()).toMatchObject({
      requirements: {},
      suggested: ["claude", "codex"],
    });
    const profiles = [
      { id: "subscription", agent: "codex", auth: "subscription" },
      { id: "wrong", agent: "claude", auth: "subscription" },
      { id: "available", agent: "opencode", auth: "api_key" },
      { id: "workspace-key", agent: "claude", auth: "api_key", ownerUserId: null },
      { id: "removed", agent: "claude", auth: "api_key", removedAt: 2 },
      { id: "disabled", agent: "claude", auth: "api_key", enabled: 0 },
      { id: "empty", agent: "claude", auth: "api_key" },
    ] as const;
    for (const profile of profiles) {
      await seed(db, (q) =>
        q.orm.insert(q.t.agentAccount).values({
          workspaceId: "workspace",
          ownerUserId: "member",
          createdAt: 1,
          updatedAt: 1,
          label: "private-" + profile.id,
          ...profile,
        }),
      );
      if (profile.id !== "empty") await seedCredential(db, profile.id, profile.agent);
    }
    const expired = (version: number) =>
      updateSetting(db, "agent-auth:subscription", () =>
        JSON.stringify({ health: "auth-expired", version }),
      );
    await expired(1);
    const saved = await send(change);
    expect(saved.status).toBe(200);
    expect(saved.headers.get("cache-control")).toBe("no-store");
    expect(await saved.json()).toEqual({
      ...change,
      suggested: ["claude", "codex"],
      members: [
        {
          id: "admin",
          name: "Admin",
          states: { codex: "missing", claude: "missing", opencode: "missing" },
        },
        {
          id: "member",
          name: "Member",
          states: { codex: "expired", claude: "wrong_type", opencode: "ready" },
        },
      ],
    });
    expect(await db.run((q) => readRequiredAccountsSteps(q, "other"))).toEqual({});
    const setup = await fetch(origin + "/api/setup", { headers: { cookie: fixture.cookie } });
    const body = (await setup.json()) as { accountNeeds: unknown[] };
    expect(body.accountNeeds).toHaveLength(2);
    expect(body.accountNeeds).toContainEqual({
      agent: "claude",
      type: "api_key",
      state: "wrong_type",
    });
    expect(body.accountNeeds).toContainEqual({
      agent: "codex",
      type: "subscription",
      state: "expired",
    });
    expect(body).not.toHaveProperty("members");
    await expired(0);
    const refreshed = (await (await send()).json()) as { members: { states: { codex: string } }[] };
    expect(refreshed.members[1]?.states.codex).toBe("ready");

    const home = origin + "/changed-defaults";
    const settings = useMemorySettings(
      home,
      undefined,
      loadDeploymentDefaults({
        PAWS_DEFAULT_IMPLEMENTER_AGENT: "codex",
        PAWS_DEFAULT_IMPLEMENTER_MODEL: "writing",
        PAWS_DEFAULT_REVIEWER_AGENT: "codex",
        PAWS_DEFAULT_REVIEWER_MODEL: "review",
      }),
    );
    try {
      const next = await handleRequiredAccountsRequest(
        new Request(origin + REQUIRED_ACCOUNTS_PATH),
        {
          home,
          store: db,
          csrfToken: fixture.adminCsrfToken,
          principal: { workspaceId: "workspace", userId: "admin", role: "admin" },
        },
      );
      expect(await next.json()).toMatchObject({ ...change, suggested: ["codex"] });
    } finally {
      settings.release();
    }
    for (const update of [
      { role: "observer" },
      { role: "member", active: 0 },
      { active: 1, revokedAt: 2 },
    ]) {
      await seed(db, (q) =>
        q.orm
          .update(q.t.workspaceMember)
          .set(update)
          .where(eq(q.t.workspaceMember.userId, "member")),
      );
      expect(((await (await send()).json()) as { members: unknown[] }).members).toHaveLength(1);
    }
    expect(await (await send({ requirements: {} })).json()).toMatchObject({ requirements: {} });
  } finally {
    await fixture.close();
  }
});
