import { bindingName } from "../src/plugin-settings";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import ciMain from "../packages/plugin-ci-main/src/plugin";
import sentry from "../packages/plugin-sentry/src/plugin";
import { sealSecret } from "../src/credentials";
import {
  getWorkItemSteps,
  mcpStartRequestSteps,
  openMcpStartRequestSteps,
  proposedWorkSteps,
  replaceSecretSteps,
  workStartForKeySteps,
  workStartSteps,
  type Db,
} from "../src/db";
import { createExtensions } from "../src/extensions";
import { riskApprovalFor } from "../src/loop";
import type { CodeHost } from "../src/plugins";
import { issueWorkspaceSession, type WorkspacePrincipal } from "../src/workspace";
import {
  approveWork,
  handleWorkRequest,
  saveWork,
  startWorkFromIssue,
  PROJECT_ROUTES_PATH,
  WORK_API_PATH,
  WORK_PROPOSALS_PATH,
  WORK_SCHEDULES_PATH,
} from "../src/work-start";
import { eventDelivery, installExtension } from "./extension-site";
import { scratchDirectory } from "./local/scratch";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { savePluginValues } from "./plugin-values";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const principal = (userId: string, role: string): WorkspacePrincipal => ({
  workspaceId: "workspace",
  userId,
  role: role as WorkspacePrincipal["role"],
  authenticatedAt: 1,
  teamIds: [],
});
const ADA = principal("ada", "member");
const BEA = principal("bea", "member");
const OLA = principal("ola", "observer");

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" },
        { id: "bea", linearUserId: "linear-bea", name: "Bea", email: "bea@example.test" },
        { id: "ola", linearUserId: "linear-ola", name: "Ola", email: "ola@example.test" },
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values([
        {
          workspaceId: "workspace",
          userId: "ada",
          role: "member",
          source: "manual",
          active: 1,
          checkedAt: 1,
        },
        {
          workspaceId: "workspace",
          userId: "bea",
          role: "member",
          source: "manual",
          active: 1,
          checkedAt: 1,
        },
        {
          workspaceId: "workspace",
          userId: "ola",
          role: "observer",
          source: "manual",
          active: 1,
          checkedAt: 1,
        },
      ]),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "workspace", repository: "Acme/Gadgets", teamId: "team" }),
  );
  return db;
}

const get = () => new Request(`http://paws.test${WORK_API_PATH}`);
const post = (body: unknown) =>
  new Request(`http://paws.test${WORK_API_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const form = {
  clientToken: "token-1",
  title: "Sort widgets by colour",
  brief: "Add a colour sort to the widget list.",
  acceptanceCriteria: "",
  repository: "acme/widgets",
};

test("a member sees every connected repository", async () => {
  const store = await openStore();
  const response = (await handleWorkRequest(get(), { store, principal: ADA }))!;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    canStart: true,
    reason: null,
    repositories: ["Acme/Gadgets", "acme/widgets"],
  });
});

test("a member starts work from the form and gets the key of its session page", async () => {
  const store = await openStore();
  const response = (await handleWorkRequest(post(form), { store, principal: ADA }))!;
  expect(response.status).toBe(201);
  const started = (await response.json()) as { itemId: string; key: string; created: boolean };
  expect(started.created).toBe(true);
  expect(started).toMatchObject({ admission: "queued" });
  expect(started.key).toMatch(/^PAWS-\d+$/);
  const [item] = await store.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(item).toMatchObject({ id: started.itemId, state: "queued", ownerUserId: "ada" });
  const [start] = await store.run((q) => q.all(q.orm.select().from(q.t.workStart)));
  expect(start).toMatchObject({ repository: "acme/widgets", startedBy: "ada", mode: "code" });
});

test("a double submit with the same client token creates one work item", async () => {
  const store = await openStore();
  const [first, second] = await Promise.all([
    handleWorkRequest(post(form), { store, principal: ADA }),
    handleWorkRequest(post(form), { store, principal: ADA }),
  ]);
  const bodies = (await Promise.all([first!.json(), second!.json()])) as { itemId: string }[];
  expect(bodies[0]!.itemId).toBe(bodies[1]!.itemId);
  expect([first!.status, second!.status].sort()).toEqual([200, 201]);
  const items = await store.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(1);
  const data = new FormData();
  data.set("work", JSON.stringify(form));
  const multipart = new Request(`http://paws.test${WORK_API_PATH}`, { method: "POST", body: data });
  expect((await handleWorkRequest(multipart, { store, principal: ADA }))!.status).toBe(200);
});

test("an empty repository leaves the choice for later", async () => {
  const store = await openStore();
  const response = (await handleWorkRequest(post({ ...form, repository: "" }), {
    store,
    principal: ADA,
  }))!;
  expect(response.status).toBe(201);
  const [start] = await store.run((q) => q.all(q.orm.select().from(q.t.workStart)));
  expect(start?.repository).toBeNull();
});

test("an observer is not offered the form and cannot submit it", async () => {
  const store = await openStore();
  const options = (await handleWorkRequest(get(), { store, principal: OLA }))!;
  expect(await options.json()).toMatchObject({ canStart: false, repositories: [] });
  const response = (await handleWorkRequest(post(form), { store, principal: OLA }))!;
  expect(response.status).toBe(403);
  expect(await store.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toEqual([]);
});

test("a stale observer session is refused once the member row says observer", async () => {
  const store = await openStore();
  const response = (await handleWorkRequest(post(form), {
    store,
    principal: principal("ola", "member"),
  }))!;
  expect(response.status).toBe(403);
});

test("the form is refused without a sign-in, without a token, and for a repository not connected", async () => {
  const store = await openStore();
  expect((await handleWorkRequest(get(), { store, principal: undefined }))!.status).toBe(401);
  const untokened = (await handleWorkRequest(post({ ...form, clientToken: "" }), {
    store,
    principal: ADA,
  }))!;
  expect(untokened.status).toBe(400);
  const elsewhere = (await handleWorkRequest(post({ ...form, repository: "other/repo" }), {
    store,
    principal: ADA,
  }))!;
  expect(elsewhere.status).toBe(400);
  expect(await elsewhere.json()).toEqual({
    error: "other/repo is not a repository this workspace has connected.",
  });
  const other = new Request("http://paws.test/api/workers");
  expect(await handleWorkRequest(other, { store, principal: ADA })).toBeNull();
});

const proposals = (body?: unknown, headers: Record<string, string> = {}) =>
  new Request(
    `http://paws.test${WORK_PROPOSALS_PATH}`,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        },
  );
type WorkOptions = Parameters<typeof handleWorkRequest>[1];
const call = async (body: unknown, options: WorkOptions, headers: Record<string, string> = {}) =>
  (await handleWorkRequest(proposals(body, headers), options))!;
const draft = {
  clientToken: "draft-1",
  title: "Sort widgets",
  brief: "Add a colour sort.",
  acceptanceCriteria: "Grey last.",
  repository: "acme/widgets",
};

test("proposals refuse outsiders and bad CSRF, and recheck repository and approval", async () => {
  const store = await openStore();
  const mine = { store, principal: ADA };
  expect((await call(draft, { store, principal: OLA })).status).toBe(403);
  expect((await call(undefined, { store, principal: OLA })).status).toBe(403);
  const { session } = await issueWorkspaceSession(store, {
    workspaceId: "workspace",
    userId: "ada",
    now: 1,
  });
  const options = { ...mine, session, origin: "https://paws.test" };
  const headers = { origin: "https://paws.test", "x-paws-csrf": session.csrfToken };
  expect((await call(draft, options, { origin: "https://paws.test" })).status).toBe(403);
  const saved = await call({ ...draft, repository: "Acme/Gadgets" }, options, headers);
  expect(saved.status).toBe(201);
  const { itemId } = (await saved.json()) as { itemId: string };
  await store.run((q) =>
    q.exec(
      q.orm
        .delete(q.t.workspaceRepository)
        .where(eq(q.t.workspaceRepository.workspaceId, "workspace")),
    ),
  );
  expect((await call({ itemId, version: 0, action: "start" }, mine)).status).toBe(400);
  const approval = await saveWork(store, {
    actor: ADA,
    ...form,
    idempotencyKey: "mcp-like",
    needsApproval: true,
    now: 2,
  });
  if (!approval.ok) throw new Error(approval.refusal.message);
  const id = approval.item.id;
  expect((await call({ itemId: id, version: 0, action: "start" }, mine)).status).toBe(409);
  await approveWork(store, { actor: ADA, itemId: id, version: 0, now: 3 });
  const revise = { itemId: id, version: 0, action: "revise", fields: { title: "Changed" } };
  expect((await call(revise, mine)).status).toBe(200);
  expect((await call({ itemId: id, version: 1, action: "start" }, mine)).status).toBe(409);
});

async function sentryProposal(store: Db, dir: string) {
  const plugin = await installExtension(store, sentry());
  const id = "extension:sentry";
  await savePluginValues(store, plugin.extension.definition, "workspace", {
    organization: "acme",
    start_as: "bea",
    projects: { web: { repository: "acme/widgets", min_events: 1 } },
  });
  const name = bindingName("workspace", id, "client-secret", "sentry-client-secret");
  const key = "synthetic-test-string";
  await store.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, key), 0));
  const body = JSON.stringify({
    action: "created",
    data: {
      issue: { id: "124", level: "error", title: "Broke", count: "2", project: { slug: "web" } },
    },
  });
  const signature = createHmac("sha256", key).update(body).digest("hex");
  const delivered = await createExtensions(store, dir, [], () => [plugin]).webhook(
    "workspace",
    "sentry",
    new Request("https://paws.test", {
      method: "POST",
      body,
      headers: { "sentry-hook-signature": signature },
    }),
  );
  expect(delivered.status).toBe(200);
}

async function ciProposal(store: Db, dir: string) {
  const plugin = await installExtension(store, ciMain());
  await savePluginValues(store, plugin.extension.definition, "workspace", { start_as: "bea" });
  const commit = "a".repeat(40);
  const repository = "acme/widgets";
  const ready = <T>(value: T) => ({ state: "ready" as const, value });
  const host = {
    files: { resolve: async () => ready({ commit }) },
    checks: async () => ({ known: true, value: [{ name: "test", state: "failed", url: null }] }),
    repositories: async () => ready([{ id: repository, defaultBranch: "main" }]),
  } as unknown as CodeHost;
  const extensions = createExtensions(store, dir, [], () => [plugin]);
  await extensions.codeHostEvent(
    "workspace",
    { kind: "checks", repository, commit } as never,
    host,
    async () => ({ vm: { packages: [] } }),
  );
  await eventDelivery(store, extensions)();
}

test.each([
  ["Sentry", sentryProposal],
  ["a failed CI run", ciProposal],
])(
  "a member starts work that %s proposed, and the start approves no merge",
  async (_name, propose) => {
    const store = await openStore();
    const dir = scratchDirectory("paws-start-");
    try {
      await propose(store, dir);
      const [proposal] = await store.run((q) => proposedWorkSteps(q, "workspace"));
      const { itemId, version } = proposal!;
      const start = { itemId, version, action: "start" };
      expect((await call(start, { store, principal: OLA })).status).toBe(403);
      expect(
        (await call({ ...start, version: version + 1 }, { store, principal: ADA })).status,
      ).toBe(409);
      expect((await store.run((q) => workStartSteps(q, itemId)))?.approvedBy).toBeNull();

      const started = await call(start, { store, principal: ADA });
      expect(started.status).toBe(201);
      expect(await store.run((q) => workStartSteps(q, itemId))).toMatchObject({
        proposedBy: "bea",
        approvedBy: "ada",
        approvedVersion: version,
        startedBy: "ada",
      });
      expect(await store.run((q) => getWorkItemSteps(q, itemId))).toMatchObject({
        state: "queued",
      });
      const merge = { itemId, head: "a".repeat(40), samePatch: async () => true };
      expect(await riskApprovalFor(store, { ...merge, publicUrl: "https://paws.test" })).toBe(
        "missing",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.each(["mcp:grant:event-source:sentry", "event-sourced", "unknown:event-source:sentry"])(
  "Start refuses work saved under the key %s until a person approves it",
  async (idempotencyKey) => {
    const store = await openStore();
    const saved = await saveWork(store, {
      actor: ADA,
      ...form,
      idempotencyKey,
      needsApproval: true,
      now: 2,
    });
    if (!saved.ok) throw new Error(saved.refusal.message);
    const start = { itemId: saved.item.id, version: 0, action: "start" };
    const refused = await call(start, { store, principal: ADA });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: "This work waits for an approval before it starts.",
    });
  },
);

test("saved proposals rank by priority, clear to normal, and keep the proposer", async () => {
  const store = await openStore();
  const mine = { store, principal: ADA };
  const first = await call({ ...draft, clientToken: "rank-1" }, mine);
  const second = await call({ ...draft, clientToken: "rank-2", title: "Second" }, mine);
  expect(first.status).toBe(201);
  expect(second.status).toBe(201);
  const one = (await first.json()) as { itemId: string; version: number };
  const two = (await second.json()) as { itemId: string; version: number };
  expect(await (await call(undefined, mine)).json()).toMatchObject({
    proposals: [
      expect.objectContaining({ itemId: one.itemId, proposedPriority: "normal" }),
      expect.objectContaining({ itemId: two.itemId, proposedPriority: "normal" }),
    ],
  });

  const ranked = await call(
    { itemId: two.itemId, version: 0, action: "revise", fields: { proposedPriority: "high" } },
    mine,
  );
  expect(ranked.status).toBe(200);
  expect(await ranked.json()).toMatchObject({
    itemId: two.itemId,
    version: 1,
    proposedPriority: "high",
    proposedBy: "ada",
    proposedByName: "Ada",
  });
  const listed = (await (await call(undefined, mine)).json()) as {
    proposals: { itemId: string; proposedPriority: string }[];
  };
  expect(listed.proposals.map((proposal) => proposal.itemId)).toEqual([two.itemId, one.itemId]);
  expect(listed.proposals[0]).toMatchObject({ proposedPriority: "high", proposedByName: "Ada" });

  const refused = await call(
    { itemId: two.itemId, version: 1, action: "revise", fields: { proposedPriority: "urgent" } },
    mine,
  );
  expect(refused.status).toBe(400);
  const cleared = await call(
    { itemId: two.itemId, version: 1, action: "revise", fields: { proposedPriority: null } },
    mine,
  );
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toMatchObject({ proposedPriority: "normal", version: 2 });
  const afterClear = (await (await call(undefined, mine)).json()) as {
    proposals: { itemId: string; proposedPriority: string }[];
  };
  expect(afterClear.proposals.map((proposal) => proposal.itemId)).toEqual([one.itemId, two.itemId]);
  expect(afterClear.proposals[1]?.proposedPriority).toBe("normal");
});

test("proposal list hides follow-ups whose origin the member cannot see", async () => {
  const store = await openStore();
  const save = (key: string) =>
    saveWork(store, {
      actor: ADA,
      ...form,
      repository: null,
      idempotencyKey: `proposal:${key}`,
    });
  const origin = await save("origin");
  const hidden = await save("hidden");
  if (!origin.ok || !hidden.ok) throw new Error("save failed");
  await seed(store, (q) =>
    q.orm.insert(q.t.itemFiledIssue).values({
      itemId: origin.item.id,
      sourceKind: "item",
      sourceRef: hidden.item.id,
      identifier: hidden.item.key,
      title: "Follow-up",
      started: false,
      filedAt: 1,
    }),
  );
  const options = { store, principal: ADA, sessionIds: [] };
  expect(await (await call(undefined, options)).json()).toEqual({
    proposals: [expect.objectContaining({ itemId: origin.item.id })],
  });
  const start = { itemId: hidden.item.id, version: 0, action: "start" };
  expect((await call(start, options)).status).toBe(404);
  expect((await call({ ...draft, clientToken: "hidden" }, options)).status).toBe(404);
});

test("dismissal needs the proposer or an admin and advances the version", async () => {
  const store = await openStore();
  const saved = await call({ ...draft, clientToken: "dismiss-key" }, { store, principal: ADA });
  expect(saved.status).toBe(201);
  const { itemId, version } = (await saved.json()) as { itemId: string; version: number };
  expect(
    (await call({ itemId, version, action: "dismiss" }, { store, principal: BEA })).status,
  ).toBe(403);
  const dismissed = await call({ itemId, version, action: "dismiss" }, { store, principal: ADA });
  expect(dismissed.status).toBe(200);
  expect((await dismissed.json()) as { version: number }).toMatchObject({ version: version + 1 });
  expect((await call({ itemId, version, action: "start" }, { store, principal: ADA })).status).toBe(
    409,
  );
});

test("saved proposal tokens never collide with immediate keys", async () => {
  const store = await openStore();
  const saved = await call(
    { ...draft, clientToken: "form-files:clash" },
    { store, principal: ADA },
  );
  expect(saved.status).toBe(201);
  const proposal = (await saved.json()) as { itemId: string; key: string; version: number };
  const list = (await (await call(undefined, { store, principal: ADA })).json()) as {
    proposals: { itemId: string }[];
  };
  expect(list.proposals.map((entry) => entry.itemId)).toContain(proposal.itemId);
  expect(
    (
      await call(
        { itemId: proposal.itemId, version: 0, action: "revise", fields: { title: "Renamed" } },
        { store, principal: ADA },
      )
    ).status,
  ).toBe(200);
});

test("an immediate token naming a saved proposal starts its own brief", async () => {
  const store = await openStore();
  const saved = await call({ ...draft, clientToken: "reserved" }, { store, principal: ADA });
  expect(saved.status).toBe(201);
  const proposal = (await saved.json()) as { itemId: string; version: number };
  const immediate = await handleWorkRequest(
    post({ ...form, clientToken: "proposal:reserved", title: "Immediate brief" }),
    { store, principal: ADA },
  );
  expect(immediate!.status).toBe(201);
  const started = (await immediate!.json()) as { itemId: string };
  expect(started.itemId).not.toBe(proposal.itemId);
  expect((await store.run((q) => getWorkItemSteps(q, proposal.itemId)))?.state).toBe("proposed");
  expect((await store.run((q) => getWorkItemSteps(q, started.itemId)))?.state).toBe("queued");
  expect(
    (await store.run((q) => workStartForKeySteps(q, "workspace", "proposal:reserved")))?.startedAt,
  ).toBeNull();
  expect(
    (await store.run((q) => workStartForKeySteps(q, "workspace", "form-files:proposal:reserved")))
      ?.startedAt,
  ).not.toBeNull();
});

test("a text-only edit keeps a saved repository that is no longer connected", async () => {
  const store = await openStore();
  const saved = await call(
    { ...draft, clientToken: "gone-repo", repository: "Acme/Gadgets" },
    { store, principal: ADA },
  );
  expect(saved.status).toBe(201);
  const { itemId, version } = (await saved.json()) as { itemId: string; version: number };
  await store.run((q) =>
    q.exec(
      q.orm
        .delete(q.t.workspaceRepository)
        .where(eq(q.t.workspaceRepository.workspaceId, "workspace")),
    ),
  );
  const revised = await call(
    {
      itemId,
      version,
      action: "revise",
      fields: {
        title: "Changed title",
        brief: draft.brief,
        acceptanceCriteria: draft.acceptanceCriteria,
        repository: "Acme/Gadgets",
      },
    },
    { store, principal: ADA },
  );
  expect(revised.status).toBe(200);
  expect(await revised.json()).toMatchObject({
    itemId,
    version: 1,
    title: "Changed title",
    repository: "Acme/Gadgets",
  });
  expect(
    (await call({ itemId, version: 1, action: "start" }, { store, principal: ADA })).status,
  ).toBe(400);
});

test("schedules require CSRF, list only your own and pause, resume or end", async () => {
  const store = await openStore();
  const saved = await call({ ...draft, clientToken: "schedule-source" }, { store, principal: ADA });
  const { itemId, version } = (await saved.json()) as { itemId: string; version: number };
  const { session } = await issueWorkspaceSession(store, {
    workspaceId: "workspace",
    userId: "ada",
    now: 1,
  });
  const now = Date.UTC(2026, 11, 22, 12);
  const options = { store, principal: ADA, session, origin: "https://paws.test", now: () => now };
  const send = (method: string, path: string, body?: unknown, csrf = true) =>
    new Request(`http://paws.test${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin: "https://paws.test",
        ...(csrf ? { "x-paws-csrf": session.csrfToken } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const body = {
    itemId,
    version,
    frequency: "daily",
    localTime: "09:00",
    timeZone: "America/New_York",
  };
  const schedulePost = (payload: unknown, csrf = true, opts = options) =>
    handleWorkRequest(send("POST", WORK_SCHEDULES_PATH, payload, csrf), opts);
  expect((await schedulePost(body, false))!.status).toBe(403);
  expect((await schedulePost({ ...body, timeZone: "+05:30" }))!.status).toBe(400);
  expect((await schedulePost(body))!.status).toBe(201);
  const { schedules } = (await (await handleWorkRequest(
    send("GET", WORK_SCHEDULES_PATH),
    options,
  ))!.json()) as {
    schedules: { id: string; itemId: string; nextOccurrence: number }[];
  };
  expect(schedules[0]).toMatchObject({ itemId, nextOccurrence: Date.UTC(2026, 11, 22, 14) });
  const patch = (action: string, opts = options) =>
    handleWorkRequest(
      send("PATCH", `${WORK_SCHEDULES_PATH}/${schedules[0]!.id}`, { action }),
      opts,
    );
  expect((await patch("pause"))!.status).toBe(200);
  expect((await patch("resume", { ...options, now: () => now + 86_400_000 }))!.status).toBe(200);
  expect((await patch("end"))!.status).toBe(200);
  expect((await patch("resume"))!.status).toBe(409);
});

test("a proposal change ends another member's pending start request without recording a decider", async () => {
  const store = await openStore();
  await seed(
    store,
    (q) =>
      q.orm.insert(q.t.mcpClient).values({
        workspaceId: "workspace",
        clientId: "client",
        kind: "registered",
        name: "Probe",
        redirectUris: ["http://127.0.0.1/callback"],
        createdAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.mcpGrant).values({
        address: "/requests/mcp-access",
        id: "grant-ada",
        workspaceId: "workspace",
        userId: "ada",
        clientId: "client",
        label: "Probe",
        scopes: ["paws:work:write"],
        createdAt: 1,
        expiresAt: 10_000_000,
      }),
  );
  const saved = await call({ ...draft, clientToken: "bea-draft" }, { store, principal: BEA });
  expect(saved.status).toBe(201);
  const { itemId } = (await saved.json()) as { itemId: string };
  await store.run((q) =>
    openMcpStartRequestSteps(q, {
      itemId,
      workspaceId: "workspace",
      grantId: "grant-ada",
      userId: "ada",
      idempotencyKey: "start-0",
      version: 0,
      requestedAt: 1,
    }),
  );
  const revised = await call(
    { itemId, version: 0, action: "revise", fields: { title: "Changed title" } },
    { store, principal: BEA },
  );
  expect(revised.status).toBe(200);
  expect(await store.run((q) => mcpStartRequestSteps(q, itemId))).toMatchObject({
    version: 0,
    resolution: "changed",
    resolvedBy: null,
  });
  const reopened = await store.run((q) =>
    openMcpStartRequestSteps(q, {
      itemId,
      workspaceId: "workspace",
      grantId: "grant-ada",
      userId: "ada",
      idempotencyKey: "start-1",
      version: 1,
      requestedAt: 5,
    }),
  );
  expect(reopened).toMatchObject({
    opened: true,
    request: { version: 1, resolution: null, resolvedBy: null },
  });
  const dismissed = await call(
    { itemId, version: 1, action: "dismiss" },
    { store, principal: BEA },
  );
  expect(dismissed.status).toBe(200);
  expect(await store.run((q) => mcpStartRequestSteps(q, itemId))).toMatchObject({
    resolution: "dismissed",
    resolvedBy: null,
  });
});

const templatesPath = "/api/work/templates";
const templateDraft = {
  name: "Widget brief",
  title: "Sort widgets",
  brief: "Add a colour sort.",
  acceptanceCriteria: "Grey last.",
  repository: "Acme/Gadgets",
};
const templateRequest = (path: string, method: string, body?: unknown, headers = {}) =>
  new Request(`http://paws.test${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

test("templates scope to the caller, require CSRF, ignore execution fields and recheck access", async () => {
  const store = await openStore();
  const { session } = await issueWorkspaceSession(store, {
    workspaceId: "workspace",
    userId: "ada",
    now: 1,
  });
  const options = { store, principal: ADA, session };
  const headers = { origin: "https://paws.test", "x-paws-csrf": session.csrfToken };
  const send = async (
    path: string,
    method: string,
    body?: unknown,
    opts: WorkOptions = options,
    extra: Record<string, string> = headers,
  ) => (await handleWorkRequest(templateRequest(path, method, body, extra), opts))!;
  expect((await send(templatesPath, "POST", templateDraft, options, {})).status).toBe(403);
  expect((await send(templatesPath, "POST", templateDraft, { store, principal: OLA })).status).toBe(
    403,
  );
  const created = await send(templatesPath, "POST", {
    ...templateDraft,
    id: "forged",
    itemId: "01J",
    files: [{ name: "secret.txt" }],
    approvals: ["ada"],
    conversation: ["private"],
  });
  expect(created.status).toBe(201);
  const template = (await created.json()) as Record<string, unknown> & { id: string };
  expect(Object.keys(template)).toHaveLength(6);
  expect(template).toMatchObject(templateDraft);
  expect(template.id).not.toBe("forged");
  expect(await store.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toEqual([]);
  const listed = (await (await send(templatesPath, "GET")).json()) as {
    templates: { id: string }[];
  };
  expect(listed.templates.map((entry) => entry.id)).toEqual([template.id]);
  const theirs = (await (
    await send(templatesPath, "GET", undefined, { store, principal: BEA })
  ).json()) as { templates: unknown[] };
  expect(theirs.templates).toEqual([]);
  const updatePath = `${templatesPath}/${template.id}`;
  const missing = async (method: string, opts = options) => {
    const response = await send(
      updatePath,
      method,
      method === "PUT" ? templateDraft : undefined,
      opts,
    );
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(templateDraft.brief);
  };
  await missing("PUT", { store, principal: BEA, session });
  const foreignMalformed = await send(updatePath, "PUT", {}, { store, principal: BEA, session });
  expect(foreignMalformed.status).toBe(404);
  expect((await send(templatesPath, "POST", { ...templateDraft, name: 42 })).status).toBe(400);
  const updated = await send(updatePath, "PUT", {
    ...templateDraft,
    name: "Renamed",
  });
  expect(updated.status).toBe(200);
  await store.run((q) =>
    q.exec(
      q.orm
        .delete(q.t.workspaceRepository)
        .where(eq(q.t.workspaceRepository.workspaceId, "workspace")),
    ),
  );
  const after = (await (await send(templatesPath, "GET")).json()) as {
    templates: { repository: string | null }[];
  };
  expect(after.templates[0]?.repository).toBeNull();
  await store.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ revokedAt: 100 })
        .where(eq(q.t.workspaceMember.userId, "ada")),
    ),
  );
  await missing("PUT");
  await missing("DELETE");
  await store.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ revokedAt: null })
        .where(eq(q.t.workspaceMember.userId, "ada")),
    ),
  );
  expect((await send(updatePath, "DELETE")).status).toBe(200);
  await missing("PUT");
});

test("routing uses project identity, current membership and a revisioned installation, separately from team access", async () => {
  const store = await openStore();
  const admin = principal("ada", "admin");
  const source = "tracker";
  const repo = "Acme/Gadgets";
  const instance = "installed-source";
  const installId = "installation";
  await seed(
    store,
    (q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ role: "admin" })
        .where(eq(q.t.workspaceMember.userId, "ada")),
    (q) =>
      q.orm.insert(q.t.issueSourceInstall).values({
        source,
        workspaceId: "workspace",
        createdAt: 1,
        updatedAt: 1,
        id: installId,
        accountId: "org",
        state: "connected",
        instance,
        connectedAt: 1,
      }),
  );
  const discoverProjects = async () => ({
    source,
    label: "Tracker",
    accountId: "org",
    installId,
    connectedAt: 1,
    items: [{ id: "project", name: "Example" }],
    next: "more",
  });
  const edit = {
    source,
    projectId: "project",
    installId,
    connectedAt: 1,
    cursor: null,
    repository: repo,
    enabled: true,
    expectedRevision: 0,
  };
  const routeRequest = async (actor: WorkspacePrincipal, body?: unknown) => {
    const request = new Request(
      "http://paws.test" + PROJECT_ROUTES_PATH,
      body
        ? {
            method: "PUT",
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }
        : {},
    );
    return (await handleWorkRequest(request, { store, principal: actor, discoverProjects }))!;
  };
  expect((await routeRequest(BEA)).status).toBe(403);
  expect((await routeRequest(BEA, edit)).status).toBe(403);
  expect((await routeRequest(admin, { ...edit, projectId: "team" })).status).toBe(409);
  expect((await routeRequest(admin, { ...edit, repository: "unlisted/repo" })).status).toBe(403);
  expect((await routeRequest(admin, edit)).status).toBe(200);
  expect((await routeRequest(admin, edit)).status).toBe(409);
  expect(await (await routeRequest(admin)).json()).toMatchObject({
    revision: 1,
    next: "more",
    projects: [{ id: "project", name: "Example", repository: repo }],
  });
  const input = {
    instance,
    eventKey: "tick-one",
    issue: { provider: source, externalId: "123", key: "X-1" },
    brief: {
      key: "X-1",
      title: "Do work",
      description: null,
      team: { id: "team", name: "Team" },
      project: { id: "project", name: "Renamed" },
    },
    owner: { workspaceId: "workspace", userId: "ada" },
  };
  expect(
    (await startWorkFromIssue(store, { ...input, owner: { ...input.owner, userId: "bea" } })).kind,
  ).toBe("refused");
  expect((await startWorkFromIssue(store, input)).kind).toBe("started");
  const rows = await store.run((q) => q.all(q.orm.select().from(q.t.workStart)));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.repository?.toLowerCase()).toBe(repo.toLowerCase());
  const moved = {
    ...input,
    eventKey: "tick-two",
    issue: { provider: source, externalId: "456", key: "X-2" },
    brief: { ...input.brief, key: "X-2", project: { id: "unbound", name: "Renamed" } },
  };
  expect((await startWorkFromIssue(store, moved)).kind).toBe("started");
  const movedItem = await store.run((q) =>
    q.one(
      q.orm
        .select()
        .from(q.t.workStart)
        .where(eq(q.t.workStart.idempotencyKey, instance + ":tick-two")),
    ),
  );
  expect(movedItem?.repository).toBeNull();
  const remove = { ...edit, expectedRevision: 1, enabled: false };
  const competing = await Promise.all([routeRequest(admin, remove), routeRequest(admin, remove)]);
  expect(competing.map(({ status }) => status).sort()).toEqual([200, 409]);
  const audit = await store.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
  expect(
    audit
      .map(({ action }) => action)
      .filter((action) => action.startsWith("project."))
      .sort(),
  ).toEqual(["project.route_removed", "project.route_set"]);
  expect((await routeRequest(admin, { ...edit, expectedRevision: 2 })).status).toBe(200);
  await seed(store, (q) =>
    q.orm.delete(q.t.workspaceRepository).where(eq(q.t.workspaceRepository.repository, repo)),
  );
  const removed = {
    ...input,
    eventKey: "tick-three",
    issue: { provider: source, externalId: "789", key: "X-3" },
    brief: { ...input.brief, key: "X-3" },
  };
  expect((await startWorkFromIssue(store, removed)).kind).toBe("refused");
  await seed(store, (q) => q.orm.update(q.t.issueSourceInstall).set({ connectedAt: 2 }));
  expect((await routeRequest(admin)).status).toBe(409);
  expect((await routeRequest(admin, { ...edit, expectedRevision: 1, enabled: false })).status).toBe(
    409,
  );
});
