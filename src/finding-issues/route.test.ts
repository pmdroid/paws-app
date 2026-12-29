import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  bindWorkItemRepository,
  latestMatchSteps,
  acceptanceJudgementSteps,
  claimReviewFindingIssueSteps,
  getWorkItem,
  saveReviewFindingIssue,
  recordReviewFindings,
  listReviewFindings,
  markReviewFindingFiled,
  insertFindingGroupRunSteps,
  insertFindingGroupSteps,
  listFindingGroups,
  listWorkItemsSteps,
  reviewFindingKey,
  workspaceSessionIds,
  insertQueuedItem,
  putWorkspaceUser,
  syncWorkspaceMember,
  type WorkspaceRole,
} from "../db";
import { saveFindingGroupSteps } from "../follow-ups";
import { handleFindingGroupsRequest } from "../dashboard";
import type { StatusReview, StatusReviewFinding } from "../dashboard";
import { issueWorkspaceSession } from "../workspace";
import { createFindingIssueRoute } from "./route";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const NOW = 1_700_000_000_000;
const ORIGIN = "https://paws.example";
const PATH = "/api/review-findings/issues";

const OLD: StatusReviewFinding = {
  severity: "P2",
  location: "src/retention/legacy.ts:7-9",
  explanation:
    "unchecked null: @alice see https://evil.example and PAS-1 — the legacy reader skips the guard\nwhen the row is empty",
  evidence: "legacy.ts:7 reads row.id with no check [click](https://evil.example)",
  preExisting: true,
  blocking: false,
  since: "new",
};

const BLOCKING: StatusReviewFinding = {
  ...OLD,
  severity: "P1",
  location: "src/retention/job.ts:44",
  explanation: "Deletes rows before the export finishes",
  preExisting: false,
  blocking: true,
};

function review(id = "independent-review"): StatusReview {
  return {
    id,
    rounds: [
      {
        attempt: 1,
        baseSha: "a1c9e07",
        headSha: "91fd0c4e5b2a",
        failOn: "P1",
        findings: [BLOCKING, OLD],
        fixed: [],
      },
    ],
  };
}

const stores: { close(): Promise<void> }[] = [];
afterEach(() => Promise.all(stores.splice(0).map((store) => store.close())));

async function freshStore() {
  const store = await tempStore();
  stores.push(store);
  return store.db;
}

async function setup(role: WorkspaceRole | null = "member") {
  const db = await freshStore();
  for (const id of ["PAS-633", "PAS-700"]) {
    await insertQueuedItem(db, { id, sessionKey: `ses_${id}` });
    await bindWorkItemRepository(db, id, {
      owner: "acme",
      repo: "widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
    });
  }
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
  );
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.linearSession).values(
        ["PAS-633", "PAS-700"].map((id) => ({
          sessionId: "ses_" + id,
          organizationId: "org",
          oauthClientId: "client",
          appUserId: "app",
          teamId: id,
          installationObservedAt: 1,
          createdAt: 0,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 0,
      }),
  );
  await putWorkspaceUser(db, {
    id: "user-1",
    linearUserId: "linear-1",
    name: "Sam",
    email: "sam@example.com",
  });
  if (role !== null)
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: "user-1",
      role,
      active: true,
      teamIds: ["PAS-633", "PAS-700"],
      now: NOW,
    });
  const { session } = await issueWorkspaceSession(db, {
    workspaceId: "ws",
    userId: "user-1",
    now: NOW,
  });
  const handle = createFindingIssueRoute({
    db,
    reviews: async () => [review()],
    now: () => NOW + 5,
  });
  const access = {
    principal: { workspaceId: "ws", userId: "user-1" },
    session,
    origin: ORIGIN,
    sessionIds: ["ses_PAS-633", "ses_PAS-700"],
  };
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    handle(
      new Request(`${ORIGIN}${PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "x-paws-csrf": session.csrfToken,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      access,
    );
  const stored = () => db.run((q) => q.all(q.orm.select().from(q.t.reviewFindingIssue)));
  return { db, post, stored, access };
}

const fileOld = (itemId = "PAS-633") => ({
  itemId,
  reviewId: "independent-review",
  location: OLD.location,
  explanation: OLD.explanation,
});

const finding = { repository: "acme/widgets", location: OLD.location, text: OLD.explanation };
const key = reviewFindingKey(finding)!;
test("a member saves a Linear finding with evidence in Paws without contacting the team", async () => {
  const { db, post, stored } = await setup();
  const response = await post(fileOld());
  expect(response?.status).toBe(200);
  const [row] = await stored();
  expect(row?.sourceKind).toBe("item");
  const issue = (await getWorkItem(db, row!.sourceRef))!;
  expect(await response!.json()).toEqual({
    identifier: issue.key,
    url: ORIGIN + "/dashboard/issues/" + issue.key,
    filed: true,
  });
  expect(issue.title).toBe(
    "unchecked null: @alice see https://evil.example and PAS-1 — the legacy reader skips the guard when the row is empty",
  );
  const body = issue.brief!.issue.description!;
  expect(body).toContain("- **Severity:** P2");
  expect(body).toContain("- **Location:** `src/retention/legacy.ts:7-9`");
  expect(body).toContain("- **Class of bug:** `unchecked null`");
  expect(body).toContain("- **Review:** `independent-review`");
  expect(body).toContain("- **Found at:** `91fd0c4e5b2a` in `acme/widgets`");
  expect(body).toContain(`- **Paws issue:** [PAS-633 in Paws](${ORIGIN}/dashboard/issues/PAS-633)`);
  expect(body).toContain(`\`\`\`text\n${OLD.explanation}\n\`\`\``);
  expect(body).toContain(`\`\`\`text\n${OLD.evidence}\n\`\`\``);
  expect(body.replace(/```text\n[\s\S]*?\n```/g, "")).not.toMatch(/@alice|evil\.example|PAS-1\b/);
  expect(await stored()).toEqual([
    expect.objectContaining({
      repository: "acme/widgets",
      path: "src/retention/legacy.ts",
      lines: "7-9",
      identifier: issue.key,
      itemId: "PAS-633",
      filedBy: "user-1",
      filedAt: NOW + 5,
    }),
  ]);
});

test("a team without Triage keeps a prior Linear issue and its link", async () => {
  const { db, post, stored } = await setup();
  const url = "https://linear.app/fake/issue/FAKE-1";
  await saveReviewFindingIssue(db, {
    key,
    repository: finding.repository,
    path: "src/retention/legacy.ts",
    lines: "7-9",
    sourceKind: "linear",
    sourceRef: "old",
    identifier: "FAKE-1",
    url,
    itemId: "PAS-633",
    filedBy: null,
    filedAt: NOW,
  });
  expect(await (await post(fileOld()))!.json()).toEqual({
    identifier: "FAKE-1",
    url,
    filed: false,
  });
  expect(await stored()).toHaveLength(1);
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.reviewFindingIssue)
        .set({ itemId: null })
        .where(eq(q.t.reviewFindingIssue.key, key)),
    ),
  );
  const hidden = (await post(fileOld()))!;
  expect(hidden.status).toBe(409);
  expect(await hidden.text()).not.toContain("FAKE-1");
});

test("another visible review can reuse the link, but a member outside the original team cannot", async () => {
  const { db, post, stored, access } = await setup();
  await post(fileOld());
  const [row] = await stored();
  for (const id of ["PAS-633", "PAS-700"]) {
    const again = await post(fileOld(id));
    expect(await again!.json()).toEqual({
      identifier: row!.identifier,
      url: row!.url,
      filed: false,
    });
  }
  await syncWorkspaceMember(db, {
    ...access.principal,
    role: "member",
    active: true,
    teamIds: ["PAS-700"],
    now: NOW + 10,
  });
  const scope = await workspaceSessionIds(db, "ws", "user-1", "client");
  expect(scope).toContain("ses_PAS-700");
  expect(scope).not.toContain("item:" + row!.sourceRef);
  expect((await post(fileOld("PAS-700")))?.status).toBe(409);
  access.sessionIds = scope;
  expect((await post(fileOld()))?.status).toBe(404);
  expect(await stored()).toHaveLength(1);
});

test("two clicks at once save one follow-up even after a stale claim", async () => {
  const { db, post, stored } = await setup();
  await db.transaction((q) =>
    claimReviewFindingIssueSteps(q, { key, finding, itemId: "PAS-633", by: "user-1", now: NOW }),
  );
  const responses = await Promise.all([post(fileOld()), post(fileOld())]);
  const [row] = await stored();
  const results = await Promise.all(
    responses.map(async (r) => (await r!.json()) as { identifier: string; filed: boolean }),
  );
  expect(results.map((r) => r.identifier)).toEqual([row!.identifier, row!.identifier]);
  expect(results.filter((r) => r.filed)).toHaveLength(1);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.workStart)))).toHaveLength(1);
});

test("a revoked member gets 403 and nothing is filed", async () => {
  const revoked = await setup();
  await syncWorkspaceMember(revoked.db, {
    workspaceId: "ws",
    userId: "user-1",
    role: "member",
    active: false,
    teamIds: [],
    now: NOW + 1,
  });
  expect((await revoked.post(fileOld()))?.status).toBe(403);
  expect(
    await revoked.db.run((q) =>
      q.all(
        q.orm
          .select({
            action: q.t.workspaceAccessAudit.action,
            subject: q.t.workspaceAccessAudit.subject,
          })
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.subject, PATH)),
      ),
    ),
  ).toEqual([{ action: "access.denied", subject: PATH }]);
});

test("a missing CSRF token or another origin is refused", async () => {
  const { post, stored } = await setup();
  expect((await post(fileOld(), { "x-paws-csrf": "" }))?.status).toBe(403);
  expect((await post(fileOld(), { origin: "https://evil.example" }))?.status).toBe(403);
  expect(await stored()).toEqual([]);
});

test("only a pre-existing finding of a visible item can be filed", async () => {
  const { post } = await setup();
  const blocking = await post({
    ...fileOld(),
    location: BLOCKING.location,
    explanation: BLOCKING.explanation,
  });
  expect(blocking?.status).toBe(409);
  const invented = await post({ ...fileOld(), explanation: "Something the page never showed" });
  expect(invented?.status).toBe(409);
  expect((await post(fileOld("PAS-999")))?.status).toBe(404);
  expect((await post({ itemId: "PAS-633" }))?.status).toBe(400);
});

test("signed out is 401, and other paths are not this route's", async () => {
  const handle = createFindingIssueRoute({
    db: await freshStore(),
    reviews: async () => [],
  });
  expect(
    (await handle(new Request(`${ORIGIN}${PATH}`, { method: "POST" }), undefined))?.status,
  ).toBe(401);
  expect(await handle(new Request(`${ORIGIN}/api/other`), undefined)).toBeNull();
});

async function bothRoutes() {
  const f = await setup("admin");
  const { db, access } = f;
  const id = crypto.randomUUID();
  const runId = crypto.randomUUID();
  await recordReviewFindings(db, {
    itemId: "PAS-633",
    repository: finding.repository,
    head: "b".repeat(40),
    seenAt: NOW,
    reviewed: [],
    findings: [
      {
        review: "independent",
        severity: "P2",
        location: finding.location,
        text: finding.text,
        bugClass: "null",
        why: "pre-existing",
      },
    ],
  });
  const [row] = await listReviewFindings(db);
  await db.transaction(function* (q) {
    yield* insertFindingGroupRunSteps(q, {
      id: runId,
      workspaceId: "ws",
      day: "2026-12-26",
      startedAt: NOW,
      status: "running",
      fingerprint: "a",
    });
    yield* insertFindingGroupSteps(q, {
      id,
      runId,
      workspaceId: "ws",
      repository: finding.repository,
      teamId: "PAS-633",
      title: "Guard the reader",
      summary: "Handle missing values",
      scope: "retention",
      suggestedIssue: null,
      memberIds: [row!.id],
      createdAt: NOW,
    });
  });
  const group = () =>
    handleFindingGroupsRequest(
      new Request(ORIGIN + "/api/finding-groups", {
        method: "POST",
        body: JSON.stringify({ action: "file", id }),
      }),
      {
        store: db,
        principal: access.principal,
        sessionIds: access.sessionIds,
        saveGroup: saveFindingGroupSteps,
      },
    );
  const proposals = async () =>
    (await db.run(listWorkItemsSteps)).filter((item) => item.state === "proposed");
  return { ...f, group, proposals, row: row! };
}

test("an existing group filing cannot be duplicated from a review", async () => {
  const { db, row, post, proposals } = await bothRoutes();
  await markReviewFindingFiled(db, { key: row.key, issue: "PAS-77", by: "Sam", now: NOW });
  const blocked = await post(fileOld());
  expect(blocked?.status).toBe(409);
  expect(await blocked?.text()).not.toContain("PAS-77");
  expect(await proposals()).toHaveLength(0);
});

test.each(["group", "review"])(
  "a %s click racing the other route saves one proposal",
  async (first) => {
    const { db, group, post, proposals, stored } = await bothRoutes();
    const reviewClick = () => post(fileOld());
    const calls = first === "group" ? [group, reviewClick] : [reviewClick, group];
    const responses = await Promise.all(calls.map((call) => call()));
    expect(responses.map((r) => r?.status).sort()).toEqual([200, 409]);
    expect(await proposals()).toHaveLength(1);
    const saved = (await listFindingGroups(db, "ws")).filter((g) => g.status === "filed");
    expect(saved.length + (await stored()).length).toBe(1);
  },
);

test("acceptance decisions follow text, reject a stale answer and require a visible item and active member", async () => {
  const { db, access } = await setup();
  const itemId = "PAS-633";
  const snapshot = (text: string, id = "p") =>
    db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ acceptanceSnapshot: { hash: text, scenarios: [{ id, text }] } })
          .where(eq(q.t.workItem.id, itemId)),
      ),
    );
  await snapshot("Retry");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.closeoutProgress).values({
        id: "progress",
        itemId,
        taskId: itemId,
        base: "b",
        head: "h",
        policyDigest: "p",
        startedAt: NOW,
        updatedAt: NOW,
        decision: "rejected",
      }),
    (q) =>
      q.orm.insert(q.t.closeoutStep).values({
        progressId: "progress",
        stepId: "review",
        kind: "review",
        state: "failed",
        command: "review",
        attempt: 1,
        ordinal: 0,
        issueMatch: {
          block: true,
          hash: "Retry",
          points: [{ id: "p", verdict: "missing", reason: "No retry" }],
          notAskedFor: [],
          notChecked: 0,
        },
      }),
  );
  const latest = () => db.run((q) => latestMatchSteps(q, itemId));
  const current = (await latest())!;
  const handle = createFindingIssueRoute({ db, reviews: async () => [] });
  const post = async (decision: string, token = current.review, scope = access, origin = ORIGIN) =>
    (
      await handle(
        new Request(ORIGIN + "/api/review-findings/acceptance", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin,
            "x-paws-csrf": access.session.csrfToken,
          },
          body: JSON.stringify({ itemId, review: token, decision, point: "p" }),
        }),
        scope,
      )
    )?.status;
  expect(await post("not_needed", "stale")).toBe(409);
  expect(await post("not_needed", current.review, { ...access, sessionIds: [] })).toBe(404);
  expect(await post("not_needed", current.review, access, "https://other.example")).toBe(403);
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "verifying" }).where(eq(q.t.workItem.id, itemId)),
  );
  expect(await post("not_needed")).toBe(200);
  const jobs = await db.run((q) => q.all(q.orm.select({ payload: q.t.job.payload }).from(q.t.job)));
  expect(jobs).toContainEqual({ payload: { itemId, decide: true } });
  expect((await latest())?.points[0]?.choice?.by).toBe("Sam");
  expect(await post("undo")).toBe(200);
  expect((await latest())?.points[0]?.choice).toBeUndefined();
  expect(await post("counts_as_met")).toBe(200);
  const settled = async () =>
    (await db.run((q) => acceptanceJudgementSteps(q, itemId))).points[0]?.settled;
  await snapshot("Retry", "moved");
  expect(await settled()).toBe(true);
  await snapshot("Retry again");
  expect(await settled()).toBe(false);
  expect(await latest()).toBeNull();
  await db.run((q) => q.exec(q.orm.update(q.t.workspaceMember).set({ active: 0 })));
  expect(await post("undo")).toBe(403);
});
