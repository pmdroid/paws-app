import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { startServer } from "../src/server";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";

test("the stuck-work report requires an admin and scopes both items and counts to their workspace", async () => {
  const f = await startDashboardFixture();
  try {
    await seed(
      f.db,
      (q) =>
        q.orm.insert(q.t.workspace).values({
          id: "other",
          linearOrganizationId: "org-b",
          name: "Other workspace",
          createdAt: 0,
        }),
      (q) =>
        q.orm
          .update(q.t.linearSession)
          .set({ organizationId: "org-b" })
          .where(eq(q.t.linearSession.sessionId, "session-other")),
    );
    const url = f.origin + "/api/stuck-work";
    const headers = { cookie: f.adminCookie };
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { cookie: f.cookie } })).status).toBe(403);
    expect((await fetch(url + "?workspaceId=other", { headers })).status).toBe(403);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(
        (
          await fetch(url, {
            method,
            headers: { ...headers, origin: f.origin, "x-paws-csrf": f.adminCsrfToken },
          })
        ).status,
      ).toBe(405);

    const response = await fetch(url, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const result = (await response.json()) as {
      items: { itemId: string; driver: string }[];
      counts: Record<string, number>;
    };
    expect(result.items.map(({ itemId }) => itemId).sort()).toEqual(["PAS-1", "PAS-3"]);
    expect(result.items.find((item) => item.itemId === "PAS-1")?.driver).toBe("question");
    expect(result.counts.question).toBe(1);
    expect(Object.values(result.counts).reduce((sum, count) => sum + count, 0)).toBe(2);

    const unscoped = startServer({ port: 0, hostname: "127.0.0.1", db: f.db });
    try {
      expect((await fetch(`http://127.0.0.1:${unscoped.port}/api/stuck-work`)).status).toBe(403);
    } finally {
      await unscoped.stop(true);
    }
  } finally {
    await f.close();
  }
});
