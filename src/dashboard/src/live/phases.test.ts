import { afterEach, expect, test } from "bun:test";
import { insertQueuedItem, saveItemHolds } from "../../../db";
import { parseIssueListResponse, parseOverviewResponse } from "../contract";
import { createLiveStatusProvider } from "./provider";
import { seed } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const NOW = Date.parse("2026-12-14T12:00:00.000Z");

async function world() {
  const { db, close } = await tempStore();
  open.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "w", linearOrganizationId: "org", name: "W", createdAt: 0 }),
    ...["ses_mine", "ses_other"].map(
      (sessionId) => (q: Parameters<Parameters<typeof seed>[1]>[0]) =>
        q.orm.insert(q.t.linearSession).values({
          sessionId,
          organizationId: "org",
          oauthClientId: "fixture",
          appUserId: "app",
          teamId: "team",
          installationObservedAt: 1,
          createdAt: 0,
        }),
    ),
  );
  await insertQueuedItem(db, { id: "ENG-1", sessionKey: "ses_mine", now: NOW - 9_000 });
  await insertQueuedItem(db, { id: "ENG-2", sessionKey: "ses_mine", now: NOW - 8_000 });
  await insertQueuedItem(db, { id: "ENG-3", sessionKey: "ses_other", now: NOW - 7_000 });
  await insertQueuedItem(db, { id: "ENG-4", sessionKey: "ses_gone", now: NOW - 6_000 });
  await saveItemHolds(
    db,
    [{ itemId: "ENG-1", reason: "blocked", blockers: ["ENG-2", "ENG-3"] }],
    NOW - 5_000,
  );
  const provider = (sessionIds?: string[]) =>
    createLiveStatusProvider(db, { sessionIds, env: {}, now: () => new Date(NOW) });
  return { provider };
}

const blocked = (text: string) => ({
  code: "blocked",
  text,
  kind: "waiting" as const,
  since: new Date(NOW - 5_000).toISOString(),
  lastSignalAt: new Date(NOW - 5_000).toISOString(),
});

test("issues, the issue page and the overview carry each item's current phase", async () => {
  const { provider } = await world();
  const admin = provider();

  const list = parseIssueListResponse(JSON.parse(JSON.stringify(await admin.issues())));
  if (!list.ok) throw new Error(list.error);
  expect(list.response.issues.find((issue) => issue.id === "ENG-1")?.currentPhase).toEqual(
    blocked("Blocked by ENG-2 and ENG-3"),
  );
  expect(list.response.issues.find((issue) => issue.id === "ENG-4")).not.toHaveProperty(
    "currentPhase",
  );
  expect(list.response.issues.find((issue) => issue.id === "ENG-3")?.currentPhase?.kind).toBe(
    "waiting",
  );

  const detail = await admin.issue("ENG-1");
  expect(detail?.issue.currentPhase).toEqual(blocked("Blocked by ENG-2 and ENG-3"));
  expect((await admin.issue("ENG-4"))?.issue).not.toHaveProperty("currentPhase");

  const overview = parseOverviewResponse(JSON.parse(JSON.stringify(await admin.overview())));
  if (!overview.ok) throw new Error(overview.error);
  expect(overview.response.issues.find((issue) => issue.id === "ENG-1")?.currentPhase).toEqual(
    blocked("Blocked by ENG-2 and ENG-3"),
  );
  expect(overview.response.issues.find((issue) => issue.id === "ENG-4")).not.toHaveProperty(
    "currentPhase",
  );
});

test("a member limited to some sessions sees phases naming only issues in the response", async () => {
  const { provider } = await world();
  const member = provider(["ses_mine"]);

  const list = await member.issues();
  expect(list.issues.map((issue) => issue.id).sort()).toEqual(["ENG-1", "ENG-2"]);
  expect(list.issues.find((issue) => issue.id === "ENG-1")?.currentPhase).toEqual(
    blocked("Blocked by ENG-2 and another issue"),
  );
  const overview = await member.overview();
  expect(overview.issues.find((issue) => issue.id === "ENG-1")?.currentPhase?.text).toBe(
    "Blocked by ENG-2 and another issue",
  );
  expect((await member.issue("ENG-1"))?.issue.currentPhase?.text).toBe("Blocked by 2 other issues");
  expect(await member.issue("ENG-3")).toBeNull();
});
