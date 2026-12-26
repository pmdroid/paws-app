import { createFakeIssueProvider, fakeIssueProviderDefinition } from "../src/plugins";
import { wireSources } from "./wire-sources";
import { saveFindingGroupSteps } from "../src/follow-ups";
import { saveAndStartWork, saveWork } from "../src/work-start";
import { mockHelperModel } from "./mock-helper-model";
import { expect, test } from "bun:test";
import { eq, ne, sql } from "drizzle-orm";
import {
  findingGroupSourcesSteps,
  findingWorkSteps,
  claimFindingGroupAction,
  workspaceSessionIds,
  nativeItemVisibilityKey,
  listOutboxSteps,
  itemFiledIssuesSteps,
  insertQueuedItem,
  recordReviewFindings,
  listReviewFindings,
  listFindingGroups,
  lastFindingGroupRun,
  markReviewFindingFiled,
  setFindingGroupingSteps,
  putWorkspaceUser,
  syncWorkspaceMember,
  JobLoop,
  recoverFindingGroupRuns,
  recordLinearInstallation,
} from "../src/db";
import {
  createFindingGrouping,
  workspaceGroupingSources,
  createFakeGroupingHelper,
  validateGroups,
  registerFindingGrouping,
  type GroupingInput,
} from "../src/finding-groups";
import {
  handleFindingsRequest,
  handleFindingGroupsRequest,
  type FindingGroupsResponse,
} from "../src/dashboard";
import { createWorkspaceAccess, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { seed as write } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const epoch = Date.parse("2026-10-28T06:00:00Z");
async function seed(withWork = false) {
  const { db, close } = await tempStore();
  await write(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
  );
  await insertQueuedItem(db, { id: "item", sessionKey: "session", title: "Task", now: 1 });
  await recordReviewFindings(db, {
    itemId: "item",
    repository: "acme/app",
    head: "a".repeat(40),
    seenAt: 1000,
    reviewed: [],
    findings: [
      {
        review: "independent",
        severity: "P1",
        location: "src/auth.ts:4-6",
        text: "Use constant-time comparison",
        bugClass: "timing",
        why: "pre-existing",
      },
      {
        review: "independent",
        severity: "P2",
        location: "src/linear.ts:12",
        text: "Avoid timing leak",
        bugClass: "timing",
        why: "below failOn",
      },
    ],
  });
  const userId = await putWorkspaceUser(db, {
    id: "ada",
    linearUserId: "linear-ada",
    name: "Ada",
    email: "ada@example.invalid",
  });
  await syncWorkspaceMember(db, {
    workspaceId: "ws",
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now: 1,
  });
  let suggestedIssue = "PAS-20";
  const sessions = ["session"];
  if (withWork) {
    await write(db, (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "ws", teamId: "team", repository: "acme/app" }),
    );
    await recordLinearInstallation(db, {
      sessionId: "session",
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      teamId: "team",
      observedAtMs: 3,
    });
    const saved = await saveWork(db, {
      actor: { workspaceId: "ws", userId: "ada" },
      title: "Fix timing comparisons",
      brief: "Compare time",
      mode: "code",
      repository: "acme/app",
      idempotencyKey: "suggestion",
    });
    if (!saved.ok) throw new Error(saved.refusal.message);
    suggestedIssue = saved.item.key;
    sessions.push(nativeItemVisibilityKey(saved.item.id));
  }
  const sources = async (): Promise<GroupingInput[]> =>
    (await listReviewFindings(db)).map((f) => ({
      ...f,
      teamId: "team",
      sessionId: "session",
    }));
  const ids = (await listReviewFindings(db)).map((f) => f.id);
  const text = JSON.stringify({
    groups: [
      {
        title: "Use constant-time comparisons",
        summary: "Compare secrets without leaking timing",
        scope: "src/auth and src/linear",
        findingIds: [ids[0], 999, ids[0]],
        suggestedIssue,
      },
      {
        title: "Another group",
        summary: "Second fix",
        scope: "src",
        findingIds: ids,
        suggestedIssue: "PAS-999",
      },
    ],
  });
  const helper = createFakeGroupingHelper(text);
  const issues = { reads: [] as number[], files: [] as number[], comments: [] as number[] };
  const legacy = {
    issues: {
      async openTitles() {
        issues.reads.push(1);
        return [];
      },
      async file() {
        issues.files.push(1);
      },
      async add() {
        issues.comments.push(1);
      },
    },
  };
  let now = epoch;
  const grouping = await createFindingGrouping({
    ...legacy,
    store: db,
    sources: () => sources(),
    helper: helper.run,
    now: () => now,
  });
  return {
    db,
    close,
    sources,
    ids,
    sessions,
    helper,
    legacy,
    issues,
    grouping,
    nextDay: () => {
      now += 86400000;
    },
  };
}

test("grouping skips a missing key without claiming the day and needs no runner", async () => {
  const f = await seed();
  try {
    const { host, answers, prompts, enable } = mockHelperModel(f.db, "ws");
    const grouping = await createFindingGrouping({
      ...host,
      sources: () => f.sources(),
    });
    const run = () => grouping.run("ws", new AbortController().signal);
    await run();
    expect(await lastFindingGroupRun(f.db, "ws")).toBeNull();
    expect(f.issues.reads).toHaveLength(0);
    await enable();
    answers.push(
      JSON.stringify({
        groups: [
          {
            title: "Same fix",
            scope: "src",
            summary: "Fix",
            findingIds: [...f.ids, 999],
            suggestedIssue: null,
          },
        ],
      }),
    );
    await run();
    await run();
    expect(prompts).toHaveLength(1);
    expect((await listFindingGroups(f.db, "ws"))[0]?.memberIds.sort()).toEqual([...f.ids].sort());
  } finally {
    await f.close();
  }
});

test("daily grouping validates ids, deduplicates membership and limits suggestions to supplied Paws titles", async () => {
  const f = await seed(true);
  try {
    await Promise.all([
      f.grouping.run("ws", new AbortController().signal),
      f.grouping.run("ws", new AbortController().signal),
    ]);
    const groups = await listFindingGroups(f.db, "ws");
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.title === "Use constant-time comparisons")!.suggestedIssue).toBe(
      f.sessions[1]!,
    );
    expect(groups.find((g) => g.title === "Another group")!.suggestedIssue).toBeNull();
    expect(groups.flatMap((g) => g.memberIds).sort()).toEqual([...f.ids].sort());
    expect(f.helper.calls).toHaveLength(1);
    expect(f.issues.reads).toHaveLength(0);
    const input = f.helper.calls[0]!.prompt;
    expect(input).toContain("PAWS-1");
    expect(input).not.toContain(f.sessions[1]!);
    const get = await handleFindingGroupsRequest(
      new Request("http://localhost/api/finding-groups"),
      {
        store: f.db,
        principal: { workspaceId: "ws", userId: "ada" },
        sessionIds: f.sessions,
      },
    );
    expect(((await get!.json()) as FindingGroupsResponse).groups).toContainEqual(
      expect.objectContaining({ suggestedIssue: "PAWS-1" }),
    );
    for (const key of [
      "repository",
      "path",
      "lines",
      "severity",
      "review",
      "text",
      "bugClass",
      "itemCount",
      "status",
    ])
      expect(input).toContain(`"${key}"`);
    expect(await lastFindingGroupRun(f.db, "ws")).toMatchObject({
      status: "completed",
      tokens: 123,
      groupCount: 2,
      startedAt: epoch,
      finishedAt: epoch,
    });
    f.nextDay();
    await f.grouping.run("ws", new AbortController().signal);
    expect(f.helper.calls).toHaveLength(1);
    expect(f.issues.reads).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("filed groups survive replacement and are not regrouped", async () => {
  const f = await seed();
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const group = (await listFindingGroups(f.db, "ws"))[0]!;
    await write(f.db, (q) =>
      q.orm
        .update(q.t.findingGroup)
        .set({ status: "filed" })
        .where(eq(q.t.findingGroup.id, group.id)),
    );
    for (const id of group.memberIds)
      await markReviewFindingFiled(f.db, {
        key: (await f.sources()).find((r) => r.id === id)!.key,
        issue: "PAS-1",
        by: "Ada",
        now: epoch,
      });
    f.nextDay();
    await f.grouping.run("ws", new AbortController().signal);
    const next = await listFindingGroups(f.db, "ws");
    expect(next.find((g) => g.id === group.id)?.status).toBe("filed");
    expect(
      next
        .filter((g) => g.status === "open")
        .flatMap((g) => g.memberIds)
        .some((id) => group.memberIds.includes(id)),
    ).toBe(false);
    expect(f.helper.calls).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("empty findings and failed helpers never spend extra turns on the same UTC day", async () => {
  const f = await seed();
  try {
    const empty = await createFindingGrouping({
      store: f.db,
      sources: () => [],
      helper: f.helper.run,
      now: () => epoch,
    });
    await empty.run("ws", new AbortController().signal);
    expect(f.helper.calls).toHaveLength(0);
    expect(f.issues.reads).toHaveLength(0);
    const failed = await createFindingGrouping({
      store: f.db,
      sources: f.sources,
      helper: async () => {
        throw new Error("offline");
      },
      now: () => epoch + 86400000,
    });
    await expect(failed.run("ws", new AbortController().signal)).rejects.toThrow("offline");
    await failed.run("ws", new AbortController().signal);
    expect(f.issues.reads).toHaveLength(0);
    expect((await lastFindingGroupRun(f.db, "ws"))?.status).toBe("failed");
  } finally {
    await f.close();
  }
});

test("output schema rejects malformed groups and suggestions from another repository", async () => {
  const f = await seed();
  try {
    expect(validateGroups('{"groups":[{"title":42}]}', await f.sources(), [])).toEqual([]);
    const groups = validateGroups(
      JSON.stringify({
        groups: [
          {
            title: "Fix",
            summary: "Fix secrets",
            scope: "src",
            findingIds: f.ids,
            suggestedIssue: "OTHER-1",
          },
        ],
      }),
      await f.sources(),
      [{ identifier: "OTHER-1", title: "Secrets", repository: "acme/other" }],
    );
    expect(groups[0]!.suggestedIssue).toBeNull();
    const split = (await f.sources()).map((row) => ({ ...row, sessionId: String(row.id) }));
    const group = { title: "Private", scope: "src", summary: "Private", findingIds: f.ids };
    const text = JSON.stringify({ groups: [{ ...group, findingIds: f.ids.slice(0, 1) }, group] });
    expect(JSON.stringify(validateGroups(text, split, []))).not.toContain("Private");
  } finally {
    await f.close();
  }
});

test("scheduler honors HH:MM UTC and manual grouping can run before that time", async () => {
  const f = await seed();
  try {
    let now = epoch - 60000;
    const jobs = new JobLoop(f.db, { now: () => now, mono: () => now });
    const calls: string[] = [];
    let groupingTime = "06:30";
    await registerFindingGrouping(jobs, {
      groupingTime: () => groupingTime,
      workspaces: async () => ["ws"],
      run: async (id) => {
        calls.push(id);
      },
      now: () => now,
    });
    await jobs.tick(["findings.group.tick"]);
    expect(await jobs.tick(["findings.group"])).toBeNull();
    now = epoch;
    await jobs.tick(["findings.group.tick"]);
    expect(await jobs.tick(["findings.group"])).toBeNull();
    groupingTime = "06:00";
    now = epoch + 60000;
    await jobs.tick(["findings.group.tick"]);
    await jobs.tick(["findings.group"]);
    expect(calls).toEqual(["ws"]);
  } finally {
    await f.close();
  }
});

async function post(f: Awaited<ReturnType<typeof seed>>, body: unknown, sessionIds?: string[]) {
  return (await handleFindingGroupsRequest(
    new Request("http://localhost/api/finding-groups", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    {
      store: f.db,
      principal: { workspaceId: "ws", userId: "ada" },
      ...f.legacy,
      saveGroup: saveFindingGroupSteps,
      now: () => epoch,
      ...(sessionIds ? { sessionIds } : {}),
    },
  ))!;
}
for (const action of ["file", "add"] as const)
  test(`group ${action} saves once in Paws and files all members without Linear`, async () => {
    const f = await seed(true);
    try {
      await f.grouping.run("ws", new AbortController().signal);
      const group = (await listFindingGroups(f.db, "ws")).find((g) => g.suggestedIssue)!;
      const denied = await post(f, { action, id: group.id }, []);
      expect(denied.status).toBe(403);
      expect(f.issues.files).toHaveLength(0);
      const save = () => post(f, { action, id: group.id }, f.sessions);
      const responses = await Promise.all([save(), save()]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect((await save()).status).toBe(409);
      expect(f.issues.files).toHaveLength(0);
      expect(f.issues.comments).toHaveLength(0);
      const updated = (await listFindingGroups(f.db, "ws")).find((g) => g.id === group.id);
      expect(updated?.status).toBe(action === "file" ? "filed" : "added");
      expect(updated?.filedIssue).toBe(action === "file" ? "PAWS-2" : "PAWS-1");
      expect((await workspaceSessionIds(f.db, "ws", "ada", "client")).length).toBe(
        action === "file" ? 3 : 2,
      );
      expect((await f.db.run((q) => findingWorkSteps(q, "ws"))).map((w) => w.identifier)).toEqual([
        "PAWS-1",
      ]);
      for (const finding of (await f.sources()).filter((r) => group.memberIds.includes(r.id)))
        expect(finding).toMatchObject({
          status: "filed",
          filedIssue: updated!.filedIssue,
        });
    } finally {
      await f.close();
    }
  });

test("dismissal requires a reason, observers are denied and only admins can run now", async () => {
  const f = await seed();
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const group = (await listFindingGroups(f.db, "ws"))[0]!;
    expect((await post(f, { action: "dismiss", id: group.id, reason: " " })).status).toBe(400);
    expect(
      (await post(f, { action: "dismiss", id: group.id, reason: "Intended behavior" })).status,
    ).toBe(200);
    expect((await listFindingGroups(f.db, "ws")).find((g) => g.id === group.id)).toMatchObject({
      status: "dismissed",
      statusReason: "Intended behavior",
    });
    await write(f.db, (q) => q.orm.update(q.t.workspaceMember).set({ role: "member" }));
    expect((await post(f, { action: "run" })).status).toBe(403);
    await write(f.db, (q) => q.orm.update(q.t.workspaceMember).set({ role: "observer" }));
    expect((await post(f, { action: "file", id: group.id })).status).toBe(403);
    await write(f.db, (q) => q.orm.update(q.t.workspaceMember).set({ role: "admin" }));
    expect((await post(f, { action: "run" })).status).toBe(409);
  } finally {
    await f.close();
  }
});

test("group actions require the workspace CSRF token and same origin", async () => {
  const { startServer } = await import("../src/server");
  const f = await seed();
  const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reservation.port!;
  await reservation.stop(true);
  const origin = `http://127.0.0.1:${port}`;
  await write(f.db, (q) =>
    q.orm.update(q.t.workspaceMember).set({ source: "manual", manualRole: "admin" }),
  );
  const access = createWorkspaceAccess({
    store: f.db,
    publicUrl: origin,
    clientId: "fixture",
    installedOrganization: { id: "org", name: "Workspace" },
    memberships: {
      installation: async () => ({ id: "org", name: "Workspace" }),
      member: async (organizationId, userId) => ({
        organizationId,
        userId,
        active: true,
        guest: false,
        admin: true,
        teamIds: ["team"],
      }),
    },
  });
  const server = startServer({
    hostname: "127.0.0.1",
    port,
    db: f.db,
    workspaceAccess: access,
  });
  try {
    const session = await issueWorkspaceSession(f.db, {
      workspaceId: "ws",
      userId: "ada",
      now: Date.now(),
    });
    const headers = {
      cookie: `${WORKSPACE_COOKIE}=${session.token}`,
      origin,
      "content-type": "application/json",
    };
    for (const action of ["file", "add", "dismiss", "run"]) {
      const response = await fetch(`${origin}/api/finding-groups`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action }),
      });
      expect(response.status).toBe(403);
    }
    const response = await fetch(`${origin}/api/finding-groups`, {
      method: "POST",
      headers: { ...headers, "x-paws-csrf": session.session.csrfToken },
      body: JSON.stringify({ action: "run" }),
    });
    expect(response.status).toBe(202);
    const crossOrigin = await fetch(`${origin}/api/finding-groups`, {
      method: "POST",
      headers: {
        ...headers,
        origin: "https://other.invalid",
        "x-paws-csrf": session.session.csrfToken,
      },
      body: JSON.stringify({ action: "run" }),
    });
    expect(crossOrigin.status).toBe(403);
    expect(f.issues.files).toHaveLength(0);
    expect(f.issues.comments).toHaveLength(0);
  } finally {
    await server.stop(true);
    await f.close();
  }
});

test("an old Linear claim keeps its members during regrouping and can finish in Paws", async () => {
  const f = await seed(true);
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const group = (await listFindingGroups(f.db, "ws")).find((g) => g.suggestedIssue)!;
    expect(await claimFindingGroupAction(f.db, group.id, "file", group.memberIds)).toBe(1);
    expect((await listFindingGroups(f.db, "ws")).find((g) => g.id === group.id)?.action).toBe(
      "file",
    );
    const dismiss = await handleFindingsRequest(
      new Request("http://localhost/api/findings", {
        method: "POST",
        body: JSON.stringify({
          action: "dismiss",
          id: group.memberIds[0],
          reason: "Changed my mind",
        }),
      }),
      { store: f.db, principal: { workspaceId: "ws", userId: "ada" } },
    );
    expect(dismiss!.status).toBe(409);
    await write(f.db, (q) => q.orm.update(q.t.reviewFinding).set({ severity: "P3" }));
    f.nextDay();
    await f.grouping.run("ws", new AbortController().signal);
    expect(
      (await listFindingGroups(f.db, "ws")).filter((g) =>
        g.memberIds.some((id) => group.memberIds.includes(id)),
      ),
    ).toHaveLength(1);
    expect((await post(f, { action: "file", id: group.id })).status).toBe(200);
    expect(f.issues.files).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("large inputs fit the helper schema and rotate overflow without another finding change", async () => {
  const { groupingBatch, groupingPrompt } = await import("../src/finding-groups");
  const f = await seed();
  try {
    const source = (await f.sources())[0]!;
    const findings = Array.from({ length: 300 }, (_, i) => ({
      ...source,
      id: i + 1,
      text: "x".repeat(5000),
    }));
    const issues = Array.from({ length: 500 }, (_, i) => ({
      repository: "acme/app",
      identifier: `PAWS-${i + 1}`,
      title: "Title ".repeat(100),
    }));
    const first = groupingBatch(findings, issues, 100);
    const next = groupingBatch(findings, issues, 101);
    expect(groupingPrompt(first.open, first.issues).length).toBeLessThanOrEqual(65536);
    expect(first.open.length).toBeGreaterThan(0);
    expect(first.partial).toBe(true);
    expect(next.open.map((row) => row.id)).not.toEqual(first.open.map((row) => row.id));
    const helper = createFakeGroupingHelper('{"groups":[]}');
    let now = epoch;
    const grouping = await createFindingGrouping({
      store: f.db,
      sources: () => findings,
      helper: helper.run,
      now: () => now,
    });
    await grouping.run("ws", new AbortController().signal);
    now += 86400000;
    await grouping.run("ws", new AbortController().signal);
    expect(helper.calls).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("fenced model JSON parses and interrupted runs recover without spending another daily turn", async () => {
  const f = await seed();
  try {
    expect(validateGroups('```json\n{"groups":[]}\n```', await f.sources(), [])).toEqual([]);
    await write(f.db, (q) =>
      q.orm.insert(q.t.findingGroupRun).values({
        id: "crashed",
        workspaceId: "ws",
        day: "2026-10-28",
        startedAt: epoch,
        fingerprint: "old",
        status: "running",
      }),
    );
    await recoverFindingGroupRuns(f.db, epoch + 12 * 60000);
    expect(await lastFindingGroupRun(f.db, "ws")).toMatchObject({
      status: "failed",
      finishedAt: epoch + 12 * 60000,
    });
    await f.grouping.run("ws", new AbortController().signal);
    expect(f.helper.calls).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("a failed local save releases the group so an admin can dismiss it", async () => {
  const f = await seed();
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const group = (await listFindingGroups(f.db, "ws"))[0]!;
    expect((await post(f, { action: "file", id: group.id })).status).toBe(500);
    expect((await listFindingGroups(f.db, "ws")).find((g) => g.id === group.id)?.action).toBeNull();
    expect(
      (await post(f, { action: "dismiss", id: group.id, reason: "Track separately" })).status,
    ).toBe(200);
  } finally {
    await f.close();
  }
});

test("reopened findings can join new groups while acted-on group history survives", async () => {
  const f = await seed();
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const group = (await listFindingGroups(f.db, "ws"))[0]!;
    await post(f, { action: "dismiss", id: group.id, reason: "Already handled" });
    await write(f.db, (q) =>
      q.orm.update(q.t.reviewFinding).set({ status: "open", statusAt: epoch + 1000 }),
    );
    f.nextDay();
    await f.grouping.run("ws", new AbortController().signal);
    const groups = await listFindingGroups(f.db, "ws");
    expect(groups.find((g) => g.id === group.id)?.status).toBe("dismissed");
    expect(groups.filter((g) => g.status === "open").flatMap((g) => g.memberIds)).toContain(
      group.memberIds[0]!,
    );
  } finally {
    await f.close();
  }
});

test("claimed Linear actions save in Paws even after a review marks members gone", async () => {
  for (const action of ["file", "add"] as const) {
    const f = await seed(true);
    try {
      await f.grouping.run("ws", new AbortController().signal);
      const group = (await listFindingGroups(f.db, "ws")).find((g) => g.suggestedIssue)!;
      await claimFindingGroupAction(f.db, group.id, action, group.memberIds);
      await write(f.db, (q) => q.orm.update(q.t.reviewFinding).set({ status: "gone" }));
      expect((await post(f, { action: "file", id: group.id })).status).toBe(200);
      expect(f.issues.files.length + f.issues.comments.length).toBe(0);
      expect(
        (await f.sources())
          .filter((row) => group.memberIds.includes(row.id))
          .every((row) => row.status === "filed"),
      ).toBe(true);
    } finally {
      await f.close();
    }
  }
});

test("untouched groups follow individual dismissals immediately and locks are workspace-scoped", async () => {
  const f = await seed(true);
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const group = (await listFindingGroups(f.db, "ws"))[0]!;
    await write(
      f.db,
      (q) => q.orm.delete(q.t.findingGroup).where(ne(q.t.findingGroup.id, group.id)),
      (q) => q.orm.update(q.t.findingGroup).set({ memberIds: f.ids }),
    );
    const before = (await listFindingGroups(f.db, "ws"))[0]!;
    const dismiss = (id: number, workspaceId = "ws") =>
      handleFindingsRequest(
        new Request("http://localhost/api/findings", {
          method: "POST",
          body: JSON.stringify({ action: "dismiss", id, reason: "Handle individually" }),
        }),
        { store: f.db, principal: { workspaceId, userId: "ada" } },
      );
    expect((await dismiss(f.ids[0]!))!.status).toBe(200);
    expect((await listFindingGroups(f.db, "ws"))[0]).toMatchObject({
      memberIds: [f.ids[1]!],
      title: "Review remaining findings",
      scope: "",
      suggestedIssue: null,
    });
    expect(await claimFindingGroupAction(f.db, group.id, "add", f.ids, before)).toBe(0);
    expect((await post(f, { action: "file", id: group.id })).status).toBe(200);
    await write(
      f.db,
      (q) => q.orm.update(q.t.findingGroup).set({ status: "open", action: "file" }),
      (q) => q.orm.update(q.t.reviewFinding).set({ status: "open" }),
      (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "other", linearOrganizationId: "other-org", name: "Other", createdAt: 1 }),
    );
    await syncWorkspaceMember(f.db, {
      workspaceId: "other",
      userId: "ada",
      role: "admin",
      active: true,
      teamIds: [],
      now: Date.now(),
    });
    expect((await dismiss(f.ids[1]!, "other"))!.status).toBe(200);
    expect((await dismiss(f.ids[1]!))!.status).toBe(409);
  } finally {
    await f.close();
  }
});

test("schema accepts harmless additional keys, omitted issue suggestions and JSON prose", async () => {
  const f = await seed();
  try {
    const groups = validateGroups(
      `Here are the groups:\n${JSON.stringify({ groups: [{ title: "Fix", summary: "Shared fix", scope: "src", findingIds: f.ids, reason: "Related comparisons" }] })}\nDone.`,
      await f.sources(),
      [],
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.suggestedIssue).toBeNull();
  } finally {
    await f.close();
  }
});

test("overflow advances by a full batch and keeps groups outside the current batch", async () => {
  const f = await seed();
  try {
    const source = (await f.sources())[0]!;
    const rows = Array.from({ length: 80 }, (_, i) => ({
      ...source,
      id: i + 1,
      text: "Detail ".repeat(800),
    }));
    const batches: number[][] = [];
    let now = epoch;
    const grouping = await createFindingGrouping({
      store: f.db,
      sources: () => rows,
      now: () => now,
      helper: async (input) => {
        const json = JSON.parse(input.prompt.split("\n\n").at(-1)!) as {
          findings: { id: number }[];
        };
        const ids = json.findings.map((row) => row.id);
        batches.push(ids);
        return {
          text: JSON.stringify({
            groups: [
              { title: "Shared fix", summary: "Fix this batch", scope: "src", findingIds: ids },
            ],
          }),
        };
      },
    });
    await grouping.run("ws", new AbortController().signal);
    const before = (await listFindingGroups(f.db, "ws"))[0]!;
    now += 86400000;
    await grouping.run("ws", new AbortController().signal);
    expect(batches[1]![0]).toBe(batches[0]!.at(-1)! + 1);
    expect(batches[0]!.some((id) => batches[1]!.includes(id))).toBe(false);
    expect(
      (await listFindingGroups(f.db, "ws")).find((g) => g.id === before.id)?.memberIds,
    ).toEqual(before.memberIds);
  } finally {
    await f.close();
  }
});

test("unchanged runs record why they skipped without reading Linear or spending a turn", async () => {
  const f = await seed();
  try {
    await f.grouping.run("ws", new AbortController().signal);
    f.nextDay();
    await f.grouping.run("ws", new AbortController().signal);
    expect((await lastFindingGroupRun(f.db, "ws"))?.skipReason).toContain("No findings changed");
    expect(f.helper.calls).toHaveLength(1);
    expect(f.issues.reads).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("legacy helper text stays private before regrouping, including claimed and filed groups", async () => {
  const f = await seed(true);
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const [claimed, filed] = await listFindingGroups(f.db, "ws");
    await write(
      f.db,
      (q) => q.orm.update(q.t.findingGroupRun).set({ fingerprint: "id:legacy" }),
      (q) =>
        q.orm.update(q.t.findingGroup).set({
          title: "Restricted title",
          summary: "Restricted summary",
          scope: "Restricted path",
          suggestedIssue: "PAS-20",
        }),
      (q) =>
        q.orm
          .update(q.t.findingGroup)
          .set({ action: "add" })
          .where(eq(q.t.findingGroup.id, claimed!.id)),
      (q) =>
        q.orm
          .update(q.t.findingGroup)
          .set({ status: "filed", filedIssue: "PAS-21" })
          .where(eq(q.t.findingGroup.id, filed!.id)),
    );
    const response = await handleFindingGroupsRequest(
      new Request("http://localhost/api/finding-groups"),
      {
        store: f.db,
        principal: { workspaceId: "ws", userId: "ada" },
        sessionIds: f.sessions,
      },
    );
    const data = await response!.json();
    expect(JSON.stringify(data)).not.toContain("Restricted");
    expect(data).toMatchObject({
      groups: [
        { id: claimed!.id, action: "file", suggestedIssue: null },
        { id: filed!.id, filedIssue: "PAS-21" },
      ],
    });
    expect((await post(f, { action: "file", id: claimed!.id }, f.sessions)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("grouping refreshes earlier suggestions once and refreshes when access sources change", async () => {
  const f = await seed();
  try {
    const rows = await f.sources();
    let now = epoch;
    const grouping = await createFindingGrouping({
      store: f.db,
      sources: () => rows,
      helper: f.helper.run,
      now: () => now,
    });
    const run = () => grouping.run("ws", new AbortController().signal);
    await run();
    await write(f.db, (q) => q.orm.update(q.t.findingGroupRun).set({ fingerprint: "id:legacy" }));
    now += 86400000;
    await run();
    expect(f.helper.calls).toHaveLength(2);
    now += 86400000;
    await run();
    expect(f.helper.calls).toHaveLength(2);
    rows[0]!.sessionId = "another-source";
    now += 86400000;
    await run();
    expect(f.helper.calls).toHaveLength(3);
  } finally {
    await f.close();
  }
});

test("admin grouping covers findings reported by teams outside that admin's membership list", async () => {
  const f = await seed();
  try {
    await syncWorkspaceMember(f.db, {
      workspaceId: "ws",
      userId: "ada",
      role: "admin",
      active: true,
      teamIds: ["team-x"],
      now: 2,
    });
    for (const [sessionId, teamId] of [
      ["session", "team-x"],
      ["session-y", "team-y"],
    ])
      await recordLinearInstallation(f.db, {
        sessionId: sessionId!,
        organizationId: "org",
        oauthClientId: "client",
        appUserId: "app",
        teamId: teamId!,
        observedAtMs: 3,
      });
    await insertQueuedItem(f.db, {
      id: "team-y-item",
      sessionKey: "session-y",
      title: "Other team finding",
      now: 3,
    });
    await recordReviewFindings(f.db, {
      itemId: "team-y-item",
      repository: "acme/app",
      head: "a".repeat(40),
      seenAt: 4,
      reviewed: [],
      findings: [
        {
          review: "independent",
          severity: "P2",
          location: "src/team-y.ts:10",
          text: "Handle error",
          bugClass: "error",
          why: "pre-existing",
        },
      ],
    });
    const rows = await workspaceGroupingSources(f.db, "ws", "client");
    expect(rows.some((row) => row.teamId === "team-x")).toBe(true);
    expect(rows.some((row) => row.teamId === "team-y")).toBe(true);
  } finally {
    await f.close();
  }
});

test("grouping authority is independent of runner ownership", async () => {
  const { groupingAuthorityUser } = await import("../src/finding-groups");
  const f = await seed();
  try {
    await putWorkspaceUser(f.db, {
      id: "aaa",
      linearUserId: "linear-aaa",
      name: "Aaa",
      email: "aaa@example.invalid",
    });
    await syncWorkspaceMember(f.db, {
      workspaceId: "ws",
      userId: "aaa",
      role: "admin",
      active: true,
      teamIds: [],
      now: 2,
    });
    await recordLinearInstallation(f.db, {
      sessionId: "session",
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      teamId: "team",
      observedAtMs: 3,
    });
    await write(f.db, (q) =>
      q.orm.insert(q.t.runner).values({
        id: "runner",
        workspaceId: "ws",
        ownerUserId: "ada",
        name: "Runner",
        status: "active",
        createdAt: 1,
        lastSeenAt: 1,
      }),
    );
    expect(await groupingAuthorityUser(f.db, "ws")).toBe("aaa");
    expect((await workspaceGroupingSources(f.db, "ws", "client")).length).toBeGreaterThan(0);
  } finally {
    await f.close();
  }
});

test("a partial grouping cycle processes each finding and then skips unchanged snapshots", async () => {
  const f = await seed();
  try {
    const source = (await f.sources())[0]!;
    const rows = Array.from({ length: 25 }, (_, i) => ({
      ...source,
      id: i + 1,
      text: "Detail ".repeat(800),
    }));
    const covered = new Set<number>();
    let calls = 0;
    let now = epoch;
    const grouping = await createFindingGrouping({
      store: f.db,
      sources: () => rows,
      now: () => now,
      helper: async (input) => {
        const json = JSON.parse(input.prompt.split("\n\n").at(-1)!) as {
          findings: { id: number }[];
        };
        for (const row of json.findings) covered.add(row.id);
        calls++;
        return { text: '{"groups":[]}' };
      },
    });
    while (covered.size < rows.length) {
      await grouping.run("ws", new AbortController().signal);
      now += 86400000;
      if (calls > 10) throw new Error("Batch did not advance");
    }
    const completedCalls = calls;
    await grouping.run("ws", new AbortController().signal);
    expect(calls).toBe(completedCalls);
    expect((await lastFindingGroupRun(f.db, "ws"))?.skipReason).toContain("No findings changed");
  } finally {
    await f.close();
  }
});

test("daily finding updates do not reset the overflow cursor", async () => {
  const f = await seed();
  try {
    const source = (await f.sources())[0]!;
    const rows = Array.from({ length: 40 }, (_, i) => ({
      ...source,
      id: i + 1,
      text: "x".repeat(4000),
    }));
    const covered = new Set<number>();
    let now = epoch;
    const grouping = await createFindingGrouping({
      store: f.db,
      sources: () => rows,
      now: () => now,
      helper: async (input) => {
        const json = JSON.parse(input.prompt.split("\n\n").at(-1)!) as {
          findings: { id: number }[];
        };
        json.findings.forEach((row) => covered.add(row.id));
        return { text: '{"groups":[]}' };
      },
    });
    for (let day = 0; day < 6 && covered.size < rows.length; day++) {
      rows[0] = { ...rows[0]!, last: { ...rows[0]!.last, at: now } };
      await grouping.run("ws", new AbortController().signal);
      now += 86400000;
    }
    expect(covered.size).toBe(rows.length);
  } finally {
    await f.close();
  }
});

test("invalid model groups do not discard valid groups", async () => {
  const f = await seed();
  try {
    const valid = { title: "Fix", summary: "Shared fix", scope: "src", findingIds: f.ids };
    const groups = validateGroups(
      JSON.stringify({ groups: [{ title: 42 }, { ...valid, title: "x".repeat(230) }, valid] }),
      await f.sources(),
      [],
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.title).toHaveLength(200);
    expect(groups[0]!.memberIds).toEqual(f.ids);
  } finally {
    await f.close();
  }
});

test("dismissal conflicts roll back group completion and release the claim", async () => {
  const f = await seed();
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const group = (await listFindingGroups(f.db, "ws"))[0]!;
    const member = group.memberIds[0]!;
    await write(
      f.db,
      (q) =>
        q.orm.execute(
          sql.raw(
            `CREATE FUNCTION member_changed() RETURNS trigger AS $$ BEGIN UPDATE review_finding SET status='filed' WHERE id=${member}; RETURN NEW; END $$ LANGUAGE plpgsql`,
          ),
        ),
      (q) =>
        q.orm.execute(
          sql`CREATE TRIGGER member_changed AFTER UPDATE OF action ON finding_group FOR EACH ROW WHEN (NEW.action = 'dismiss') EXECUTE FUNCTION member_changed()`,
        ),
    );
    expect((await post(f, { action: "dismiss", id: group.id, reason: "Not needed" })).status).toBe(
      409,
    );
    expect((await listFindingGroups(f.db, "ws")).find((row) => row.id === group.id)).toMatchObject({
      status: "open",
      action: null,
      statusReason: null,
    });
    expect((await f.sources()).find((row) => row.id === member)?.status).toBe("filed");
  } finally {
    await f.close();
  }
});

test("overflow resumes after a stable ID when earlier findings close and wraps into the head", async () => {
  const { groupingBatch } = await import("../src/finding-groups");
  const f = await seed();
  try {
    const source = (await f.sources())[0]!;
    const rows = Array.from({ length: 25 }, (_, i) => ({
      ...source,
      id: (i + 1) * 10,
      text: "x".repeat(4000),
    }));
    const first = groupingBatch(rows, [], 0);
    const remaining = rows.filter((row) => row.id > 30);
    const second = groupingBatch(remaining, [], first.nextFindingCursor);
    expect(second.open[0]!.id).toBe(first.open.at(-1)!.id + 10);
    const tail = groupingBatch(rows, [], 230);
    expect(tail.open.slice(0, 3).map((row) => row.id)).toEqual([240, 250, 10]);
    expect(tail.open.length).toBe(first.open.length);
    expect(tail.cycleComplete).toBe(true);
    expect(tail.nextFindingCursor).toBe(tail.open.at(-1)!.id);
  } finally {
    await f.close();
  }
});

test("persisted overflow IDs survive closures between daily runs", async () => {
  const f = await seed();
  try {
    const source = (await f.sources())[0]!;
    let rows = Array.from({ length: 25 }, (_, i) => ({
      ...source,
      id: (i + 1) * 10,
      text: "x".repeat(4000),
    }));
    let now = epoch;
    const batches: number[][] = [];
    const grouping = await createFindingGrouping({
      store: f.db,
      sources: () => rows,
      now: () => now,
      helper: async (input) => {
        batches.push(
          (
            JSON.parse(input.prompt.split("\n\n").at(-1)!) as { findings: { id: number }[] }
          ).findings.map((row) => row.id),
        );
        return { text: '{"groups":[]}' };
      },
    });
    await grouping.run("ws", new AbortController().signal);
    rows = rows.slice(3);
    now += 86400000;
    await grouping.run("ws", new AbortController().signal);
    expect(batches[1]![0]).toBe(batches[0]!.at(-1)! + 10);
  } finally {
    await f.close();
  }
});

test("recovered runs cannot publish groups or overwrite interrupted history", async () => {
  const f = await seed();
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const before = await listFindingGroups(f.db, "ws");
    let now = epoch + 86400000;
    const grouping = await createFindingGrouping({
      store: f.db,
      sources: async () =>
        (await f.sources()).map((row) => ({ ...row, text: row.text + " changed" })),
      now: () => now,
      helper: async () => {
        now += 12 * 60000;
        await recoverFindingGroupRuns(f.db, now);
        return {
          text: JSON.stringify({
            groups: [{ title: "Fix", summary: "Shared fix", scope: "src", findingIds: f.ids }],
          }),
        };
      },
    });
    await expect(grouping.run("ws", new AbortController().signal)).rejects.toThrow(
      "no longer owns",
    );
    expect(await listFindingGroups(f.db, "ws")).toEqual(before);
    expect(await lastFindingGroupRun(f.db, "ws")).toMatchObject({
      status: "failed",
      error: "Grouping interrupted before completion",
      finishedAt: now,
    });
  } finally {
    await f.close();
  }
});

test("a preempted turn consumes the daily allowance and retries on the next UTC day", async () => {
  const f = await seed();
  try {
    let now = epoch;
    let attempts = 0;
    const grouping = await createFindingGrouping({
      store: f.db,
      sources: f.sources,
      now: () => now,
      helper: async () => {
        if (++attempts === 1) throw new Error("Grouping helper preempted");
        return { text: '{"groups":[]}' };
      },
    });
    await expect(grouping.run("ws", new AbortController().signal)).rejects.toThrow("preempted");
    expect(await lastFindingGroupRun(f.db, "ws")).toMatchObject({
      status: "failed",
      error: "Grouping helper preempted",
    });
    await grouping.run("ws", new AbortController().signal);
    expect(attempts).toBe(1);
    now += 86400000;
    await grouping.run("ws", new AbortController().signal);
    expect(attempts).toBe(2);
    expect((await lastFindingGroupRun(f.db, "ws"))?.status).toBe("completed");
  } finally {
    await f.close();
  }
});

test("a workspace with grouping off spends no turn and cannot run now", async () => {
  const f = await seed();
  try {
    await f.db.run((q) => setFindingGroupingSteps(q, "ws", false));
    await f.grouping.run("ws", new AbortController().signal);
    expect(f.helper.calls).toHaveLength(0);
    expect(f.issues.reads).toHaveLength(0);
    expect(await lastFindingGroupRun(f.db, "ws")).toBeNull();
    expect((await post(f, { action: "run" })).status).toBe(409);
    const listing = await handleFindingGroupsRequest(
      new Request("http://localhost/api/finding-groups"),
      { store: f.db, principal: { workspaceId: "ws", userId: "ada" } },
    );
    expect(await listing!.json()).toMatchObject({ canRun: false, enabled: false });
    await f.db.run((q) => setFindingGroupingSteps(q, "ws", true));
    await f.grouping.run("ws", new AbortController().signal);
    expect(f.helper.calls).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("only admins can mutate finding groups", async () => {
  const f = await seed();
  try {
    await write(f.db, (q) => q.orm.update(q.t.workspaceMember).set({ role: "member" }));
    for (const action of ["file", "add", "dismiss", "run"]) {
      const id = "00000000-0000-4000-8000-000000000001";
      const body =
        action === "run"
          ? { action }
          : action === "dismiss"
            ? { action, id, reason: "Duplicate" }
            : { action, id };
      const response = await post(f, body);
      expect(response.status).toBe(403);
    }
    expect(f.issues.files).toHaveLength(0);
    expect(f.issues.comments).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test.each([true, false])("file one proposal without Linear, mixed sources %s", async (mixed) => {
  const f = await seed();
  const actor = { workspaceId: "ws", userId: "ada" };
  try {
    await recordLinearInstallation(f.db, {
      sessionId: "session",
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      teamId: "team",
      observedAtMs: 3,
    });
    await write(f.db, (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "ws", teamId: "team", repository: "acme/app" }),
    );
    const origins: string[] = [];
    for (const title of ["native", mixed ? "plugin" : "standalone"]) {
      const work = await saveAndStartWork(f.db, {
        actor,
        title,
        brief: title,
        mode: "code",
        repository: "acme/app",
        idempotencyKey: title,
        ...(title === "plugin"
          ? {
              source: { provider: "fake-issues", externalId: "src", key: "F-1" },
              sourceInstance: "fake",
            }
          : {}),
      });
      if (!work.ok) throw new Error(work.refusal.message);
      origins.push(work.item.id);
      await recordReviewFindings(f.db, {
        itemId: work.item.id,
        repository: "acme/app",
        head: "a".repeat(40),
        seenAt: 2000,
        reviewed: [],
        findings: [
          {
            review: "independent",
            severity: "P1",
            location: title + ".ts:3",
            text: title + " comparison",
            bugClass: "timing",
            why: "pre-existing",
          },
        ],
      });
    }
    const sources = () => workspaceGroupingSources(f.db, "ws", mixed ? "client" : "");
    const rows = await sources();
    expect(rows).toHaveLength(mixed ? 4 : 2);
    expect(await f.db.run((q) => findingGroupSourcesSteps(q, "other"))).toEqual([]);
    expect(await workspaceGroupingSources(f.db, "ws", "")).toHaveLength(2);
    const findingIds = rows.map((finding) => finding.id);
    const proposal = {
      title: "Fix timing",
      scope: "app",
      summary: "Fix comparisons",
      findingIds,
      suggestedIssue: null,
    };
    const helper = createFakeGroupingHelper(JSON.stringify({ groups: [proposal] }));
    const grouping = await createFindingGrouping({ store: f.db, helper: helper.run, sources });
    await grouping.run("ws", new AbortController().signal);
    const [group] = await listFindingGroups(f.db, "ws");
    expect(group?.memberIds).toHaveLength(rows.length);
    const url = "http://localhost/api/finding-groups";
    const sessions = rows.map((finding) => finding.sessionId);
    const body = JSON.stringify({ action: "file", id: group!.id });
    const file = async (sessionIds: string[], clientId = "client") => {
      const req = new Request(url, { method: "POST", body });
      const options = {
        store: f.db,
        principal: actor,
        clientId,
        sessionIds,
        saveGroup: saveFindingGroupSteps,
      };
      return (await handleFindingGroupsRequest(req, options))?.status;
    };
    expect(await file(sessions.filter((id) => id !== sessions[0]))).toBe(403);
    if (mixed) {
      const visible = await workspaceSessionIds(f.db, "ws", "ada", "");
      expect(await file(sessions, "")).toBe(409);
      for (const row of rows.filter((finding) => !visible.includes(finding.sessionId)))
        await write(f.db, (q) =>
          q.orm
            .update(q.t.reviewFinding)
            .set({ status: "gone" })
            .where(eq(q.t.reviewFinding.id, row.id)),
        );
    }
    expect(await file(sessions)).toBe(200);
    expect((await listFindingGroups(f.db, "ws"))[0]!.memberIds).toEqual(group!.memberIds);
    expect(await file(sessions)).toBe(409);
    const pending = await f.db.run((q) => listOutboxSteps(q));
    const followUps = pending.filter((row) => row.op === "follow_ups");
    const proposed = await f.db.run((q) => {
      const w = q.t.workItem;
      return q.all(
        q.orm
          .select({ title: w.title, brief: w.brief, id: w.id, key: w.pawsKey })
          .from(w)
          .where(eq(w.state, "proposed")),
      );
    });
    expect(proposed).toHaveLength(1);
    expect(JSON.stringify(proposed)).toContain("/dashboard/findings");
    expect(JSON.stringify(proposed)).not.toMatch(/Fix timing|comparison|timing leak/);
    expect(followUps).toHaveLength(0);
    expect(origins).toHaveLength(2);
    for (const id of origins) {
      const links = await f.db.run((q) => itemFiledIssuesSteps(q, id));
      expect(links.map((row) => row.sourceRef)).toContain(proposed[0]!.id);
      expect(await f.db.run((q) => itemFiledIssuesSteps(q, id, "source"))).toEqual([]);
    }
    const proposalKey = nativeItemVisibilityKey(proposed[0]!.id);
    expect(await workspaceSessionIds(f.db, "ws", "ada", "client")).toContain(proposalKey);
    expect((await workspaceSessionIds(f.db, "ws", "ada", "")).includes(proposalKey)).toBe(!mixed);
    if (mixed) {
      const provider = createFakeIssueProvider({ instance: "fake" });
      const issueProviders = [
        { instance: "fake", definition: fakeIssueProviderDefinition, provider },
      ];
      const context = { signal: new AbortController().signal, isCurrent: async () => true };
      for (let retry = 0; retry < 2; retry++) {
        const wired = await wireSources(f.db, { issueProviders });
        try {
          for (const op of followUps) await wired.deliverIssueUpdate(op, context);
        } finally {
          await wired.intake.stop();
        }
      }
      expect([...provider.issues.keys()]).toEqual([]);
      const visible = await workspaceSessionIds(f.db, "ws", "ada", "");
      const findings = await handleFindingsRequest(
        new Request("http://localhost/api/findings?status=all"),
        { store: f.db, principal: actor, sessionIds: visible },
      );
      const result = (await findings!.json()) as { findings: unknown[] };
      expect(result.findings).toHaveLength(2);
      expect(JSON.stringify(result)).not.toContain(proposed[0]!.key!);
      const get = await handleFindingGroupsRequest(new Request(url), {
        store: f.db,
        principal: actor,
        sessionIds: visible,
      });
      expect(await get?.json()).toMatchObject({ groups: [] });
    }
    await write(f.db, (q) => q.orm.update(q.t.workspaceMember).set({ role: "member" }));
    const get = await handleFindingGroupsRequest(new Request(url), {
      store: f.db,
      principal: actor,
      sessionIds: sessions,
    });
    expect(await get?.json()).toMatchObject({ groups: [] });
  } finally {
    await f.close();
  }
});

test("a Linear suggestion and a hidden Paws suggestion cannot receive a group", async () => {
  for (const withWork of [false, true]) {
    const f = await seed(withWork);
    try {
      await f.grouping.run("ws", new AbortController().signal);
      const group = (await listFindingGroups(f.db, "ws")).find(
        (g) => g.title === "Use constant-time comparisons",
      )!;
      if (!withWork) {
        expect(group.suggestedIssue).toBeNull();
        await write(f.db, (q) => q.orm.update(q.t.findingGroup).set({ suggestedIssue: "PAS-20" }));
      }
      const req = new Request("http://localhost/api/finding-groups");
      const principal = { workspaceId: "ws", userId: "ada" };
      const options = { store: f.db, principal, sessionIds: ["session"] };
      const get = await handleFindingGroupsRequest(req, options);
      const { groups } = (await get!.json()) as FindingGroupsResponse;
      expect(groups.every((g) => !g.suggestedIssue)).toBe(true);
      expect((await post(f, { action: "add", id: group.id }, ["session"])).status).toBe(409);
      await insertQueuedItem(f.db, { id: "p", sessionKey: "private", title: "P", now: 1 });
      const row = { findingId: group.memberIds[0]!, itemId: "p", headSha: "a", seenAt: 1 };
      await write(f.db, (q) => q.orm.insert(q.t.reviewFindingItem).values(row));
      expect((await post(f, { action: "file", id: group.id }, f.sessions)).status).toBe(403);
      expect(f.issues.comments).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
});

test("a target closed after grouping cannot be added to, and the group stays open", async () => {
  const f = await seed(true);
  try {
    await f.grouping.run("ws", new AbortController().signal);
    const group = (await listFindingGroups(f.db, "ws")).find((g) => g.suggestedIssue)!;
    await write(f.db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "cancelled" })
        .where(eq(q.t.workItem.pawsKey, "PAWS-1")),
    );
    expect((await post(f, { action: "add", id: group.id }, f.sessions)).status).toBe(409);
    expect((await listFindingGroups(f.db, "ws")).find((g) => g.id === group.id)).toMatchObject({
      status: "open",
      action: null,
    });
    expect(f.issues.comments).toHaveLength(0);
  } finally {
    await f.close();
  }
});
