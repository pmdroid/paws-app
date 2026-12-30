import { expect, test } from "bun:test";
import { tempStore } from "../../test/pglite";
import { workspaceWithRunners } from "../../test/runner-slot-fixture";
import { handlePullReady } from "./pull-request-ready";

test("ready settings enforce workspace permissions and let a member reset their override", async () => {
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
    expect(await (await request()).json()).toEqual({
      defaults: { mode: "green_and_quiet", minutes: 10 },
      personal: null,
    });
    const defaults = { mode: "checks_passed", minutes: 5 };
    const personal = { mode: "never", minutes: 10 };
    const save = { workspace: true, choice: defaults };
    expect((await request(save)).status).toBe(403);
    expect((await request(save, "admin", "invalid")).status).toBe(403);
    expect((await request(save, "admin")).status).toBe(200);
    expect(
      (await request({ workspace: false, choice: { mode: "green_and_quiet", minutes: 121 } }))
        .status,
    ).toBe(400);
    expect((await request({ workspace: false, choice: personal })).status).toBe(200);
    expect(await (await request()).json()).toEqual({ defaults, personal });
    expect(await (await request({ workspace: false, choice: null })).json()).toEqual({
      defaults,
      personal: null,
    });
  } finally {
    await close();
  }
});
