import { afterEach, expect, test } from "bun:test";
import { createWorkspaceAccess } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const origin = "https://paws.example";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

for (const failing of [false, true])
  test(`a Linear sign-in is passed on to link the account, failing=${failing}`, async () => {
    const store = await tempStore();
    cleanups.push(() => store.close());
    await seed(store.db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
    );
    const signIns: unknown[] = [];
    const access = createWorkspaceAccess({
      store: store.db,
      publicUrl: origin,
      clientId: "client",
      installedOrganization: { id: "org", name: "Workspace" },
      memberships: {
        async installation() {
          return { id: "org", name: "Workspace" };
        },
        async member(organizationId: string, userId: string) {
          return { organizationId, userId, active: true, guest: false, admin: false, teamIds: [] };
        },
      },
      onLinearSignIn: async (signIn) => {
        signIns.push(signIn);
        if (failing) throw new Error("the plugin is unavailable");
      },
      log() {},
      fetch: (async (input) => {
        if (String(input).endsWith("/oauth/token"))
          return Response.json({ access_token: "fixture-ada" });
        return Response.json({
          data: {
            viewer: {
              id: "linear-ada",
              name: "Ada",
              email: "ada@example.invalid",
              app: false,
              organization: { id: "org", name: "Workspace" },
            },
          },
        });
      }) as typeof fetch,
    });
    cleanups.push(async () => access.stop());
    const start = await access.handle(
      new Request(`${origin}/auth/linear`, { headers: { origin } }),
      { ip: "192.0.2.1" },
    );
    expect(start?.status).toBe(303);
    const state = new URL(start!.headers.get("location")!).searchParams.get("state");
    const cookie = start!.headers.get("set-cookie")!.split(";")[0]!;
    const done = await access.handle(
      new Request(`${origin}/auth/linear/callback?state=${state}&code=code`, {
        headers: { cookie },
      }),
      { ip: "192.0.2.1" },
    );
    // The sign-in goes through whether or not the plugin could link the account.
    expect(done?.status).toBe(303);
    expect(done?.headers.get("set-cookie")).toContain("paws");
    expect(signIns).toEqual([
      {
        workspaceId: "workspace",
        userId: expect.any(String),
        linearUserId: "linear-ada",
        organizationId: "org",
      },
    ]);
  });
