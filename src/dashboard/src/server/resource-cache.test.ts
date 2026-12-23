import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createResourceCache, handleStatusRequest, RESOURCE_REUSE_MS } from "./handler";
import { emptyOverview } from "../live/overview";
import { emptyIssueList } from "../live/provider";
import { recordPushOutage } from "../../../db";
import { seed } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";

function poll(headers: Record<string, string> = {}) {
  return new Request("http://127.0.0.1/api/overview", { headers });
}

describe("dashboard resource cache", () => {
  test("two polls within a second build the payload once, and a matching ETag gets 304", async () => {
    let now = 1_700_000_000_000;
    let builds = 0;
    const provider = {
      overview() {
        builds += 1;
        return emptyOverview();
      },
    };
    const resourceCache = createResourceCache({ now: () => now });
    const first = (await handleStatusRequest(poll(), { provider, resourceCache }))!;
    expect(first.status).toBe(200);
    const etag = first.headers.get("ETag")!;
    expect(etag).toMatch(/^W\/".+"$/);
    const body = await first.text();
    now += RESOURCE_REUSE_MS - 1;
    const second = (await handleStatusRequest(poll(), { provider, resourceCache }))!;
    expect(await second.text()).toBe(body);
    expect(builds).toBe(1);
    const unchanged = (await handleStatusRequest(poll({ "If-None-Match": etag }), {
      provider,
      resourceCache,
    }))!;
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe("");
    expect(unchanged.headers.get("ETag")).toBe(etag);
    expect(builds).toBe(1);
    now += 1;
    const stale = (await handleStatusRequest(poll({ "If-None-Match": '"other"' }), {
      provider,
      resourceCache,
    }))!;
    expect(stale.status).toBe(200);
    expect(builds).toBe(2);
  });

  test("polls that arrive while the payload builds wait for that build", async () => {
    let builds = 0;
    const ready = Promise.withResolvers<void>();
    const provider = {
      async overview() {
        builds += 1;
        await ready.promise;
        return emptyOverview();
      },
    };
    const resourceCache = createResourceCache();
    const polls = [1, 2, 3].map(() => handleStatusRequest(poll(), { provider, resourceCache }));
    ready.resolve();
    expect((await Promise.all(polls)).map((response) => response!.status)).toEqual([200, 200, 200]);
    expect(builds).toBe(1);
  });

  test("a build that takes longer than a second is not started again while it runs", async () => {
    let now = 0;
    let builds = 0;
    const ready = Promise.withResolvers<void>();
    const resourceCache = createResourceCache({ now: () => now });
    const source = {};
    const build = async () => {
      const built = (builds += 1);
      await ready.promise;
      return { value: built };
    };
    const slow = resourceCache.get(source, "reader", build);
    now += RESOURCE_REUSE_MS * 3;
    const late = resourceCache.get(source, "reader", build);
    ready.resolve();
    expect(await Promise.all([slow, late])).toEqual([{ value: 1 }, { value: 1 }]);
    expect(builds).toBe(1);
    now += RESOURCE_REUSE_MS - 1;
    await resourceCache.get(source, "reader", build);
    expect(builds).toBe(1);
    now += 1;
    await resourceCache.get(source, "reader", build);
    expect(builds).toBe(2);
  });

  test("a poll does not walk every other reader's entry", () => {
    const resourceCache = createResourceCache({ now: () => 0 });
    const source = {};
    const prototype = Map.prototype as unknown as Record<symbol, () => unknown>;
    const iterate = prototype[Symbol.iterator]!;
    let walks = 0;
    prototype[Symbol.iterator] = function (this: Map<unknown, unknown>) {
      walks += 1;
      return iterate.call(this);
    };
    try {
      for (let reader = 0; reader < 100; reader += 1)
        void resourceCache.get(source, `reader-${reader}`, async () => ({ value: reader }));
    } finally {
      prototype[Symbol.iterator] = iterate;
    }
    expect(walks).toBeLessThanOrEqual(1);
  });

  test("each reader gets its own payload, and a failed build is not reused", async () => {
    let builds = 0;
    let fail = true;
    const provider = {
      overview() {
        builds += 1;
        if (fail) throw new Error("database is locked");
        return emptyOverview();
      },
    };
    const resourceCache = createResourceCache();
    const failed = await handleStatusRequest(poll(), { provider, resourceCache });
    expect(failed!.status).toBe(500);
    fail = false;
    await handleStatusRequest(poll(), { provider, resourceCache, sessionIds: ["a"] });
    await handleStatusRequest(poll(), { provider, resourceCache, sessionIds: ["b"] });
    await handleStatusRequest(poll(), { provider, resourceCache, sessionIds: ["a"] });
    expect(builds).toBe(3);
  });

  test("viewers sharing a reader share non-issue resources but not archive controls", async () => {
    let overviews = 0;
    let issues = 0;
    const provider = {
      overview() {
        overviews += 1;
        return emptyOverview();
      },
      issues() {
        issues += 1;
        return emptyIssueList();
      },
    };
    const resourceCache = createResourceCache({ now: () => 0 });
    const one = { workspaceId: "w", userId: "one" };
    const two = { workspaceId: "w", userId: "two" };
    await handleStatusRequest(poll(), {
      provider,
      resourceCache,
      sessionIds: ["s"],
      viewer: one,
    });
    await handleStatusRequest(poll(), {
      provider,
      resourceCache,
      sessionIds: ["s"],
      viewer: two,
    });
    await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), {
      provider,
      resourceCache,
      sessionIds: ["s"],
      viewer: one,
    });
    await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), {
      provider,
      resourceCache,
      sessionIds: ["s"],
      viewer: two,
    });
    await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), {
      provider,
      resourceCache,
      sessionIds: ["s"],
      viewer: one,
    });
    expect([overviews, issues]).toEqual([1, 2]);
  });

  test("without a cache every poll builds the payload", async () => {
    let builds = 0;
    const provider = {
      overview() {
        builds += 1;
        return emptyOverview();
      },
    };
    await handleStatusRequest(poll(), { provider });
    await handleStatusRequest(poll(), { provider });
    expect(builds).toBe(2);
  });

  test("a reader's scope never replays another reader's diagnostics", async () => {
    const { db, close } = await tempStore();
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "w", linearOrganizationId: "org", name: "W", createdAt: 0 }),
    );
    for (const team of ["a", "b"]) {
      await seed(
        db,
        (q) =>
          q.orm
            .insert(q.t.workspaceRepository)
            .values({ workspaceId: "w", repository: `fixture/team-${team}`, teamId: team }),
        (q) =>
          q.orm.insert(q.t.linearSession).values({
            sessionId: `s-${team}`,
            organizationId: "org",
            oauthClientId: "fixture",
            appUserId: "app",
            teamId: team,
            installationObservedAt: 1,
            createdAt: 0,
          }),
      );
      await recordPushOutage(db, {
        repository: `fixture/team-${team}`,
        error: "denied",
        jobId: null,
        installationUrl: null,
        now: 0,
        delayMs: () => 60_000,
      });
    }
    const resourceCache = createResourceCache({ now: () => 0 });
    const read = async (sessionIds: string[]) => {
      const response = await handleStatusRequest(poll(), {
        store: db,
        resourceCache,
        sessionIds,
      });
      const body = (await response!.json()) as { pushOutages: Array<{ repository: string }> };
      return body.pushOutages.map((outage) => outage.repository).sort();
    };
    for (let round = 0; round < 2; round += 1) {
      expect(await read(["s-a", "s-b"])).toEqual(["fixture/team-a", "fixture/team-b"]);
      expect(await read(["s-a"])).toEqual(["fixture/team-a"]);
    }
    expect(await read([])).toEqual([]);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workspaceRepository)
        .set({ repository: "fixture/other" })
        .where(eq(q.t.workspaceRepository.teamId, "b")),
    );
    expect(await read(["s-a", "s-b"])).toEqual(["fixture/team-a"]);
    await close();
  });
});
