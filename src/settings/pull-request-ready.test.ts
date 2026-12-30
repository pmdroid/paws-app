import { expect, test } from "bun:test";
import { tempStore } from "../../test/pglite";
import { workspaceWithRunners } from "../../test/runner-slot-fixture";
import { handlePullReady } from "./pull-request-ready";

test("ready settings enforce workspace permissions and reject personal overrides", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace, userId } = await workspaceWithRunners(db);
    const request = (body?: unknown, role: "admin" | "member" = "member", token = "secret") =>
      handlePullReady(
        new Request("http://localhost/api/settings/pull-request-ready", {
          method: body ? "PUT" : "GET",
          headers: { "content-type": "application/json", "x-paws-csrf": token },
          body: JSON.stringify(body),
        }),
        db,
        { workspaceId: workspace.id, userId, role, teamIds: [], authenticatedAt: Date.now() },
        "secret",
      );
    expect(await (await request()).json()).toEqual({ mode: "green_and_quiet", minutes: 10 });
    const defaults = { mode: "checks_passed", minutes: 5 };
    expect((await request(defaults)).status).toBe(403);
    expect((await request(defaults, "admin", "invalid")).status).toBe(403);
    expect((await request(defaults, "admin")).status).toBe(200);
    expect((await request({ ...defaults, minutes: 121 }, "admin")).status).toBe(400);
    expect((await request({ workspace: false, choice: defaults }, "admin")).status).toBe(400);
    expect(await (await request()).json()).toEqual(defaults);
  } finally {
    await close();
  }
});
