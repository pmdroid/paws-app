import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { scratchDirectory } from "./local/scratch";
import { bindingName } from "../src/settings";
import { sealSecret } from "../src/credentials";
import { createProvider } from "../packages/plugin-1password/src/plugin";
import mcp from "../packages/plugin-mcp/src/plugin";
import sentry from "../packages/plugin-sentry/src/plugin";
import { acceptSignal } from "../src/extensions/events";
import { createExtensions } from "../src/extensions";
import { pluginSettings } from "../src/loop";
import { definePlugin, type AgentToolPlugin } from "../src/plugins";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  replaceSecretSteps,
  PluginSwitch,
  setWorkspacePluginSwitchSteps,
  recordPreviewSteps,
  livePreviewSteps,
  previewApprovalsSteps,
  approvePreview,
  claimNextJob,
  acceptanceSnapshotSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  itemOwnerUserIdSteps,
  JobLoop,
  listWorkItemEventRowsSteps,
  proposedWorkSteps,
  workScheduleSteps,
  workStartSteps,
  type Db,
  type Q,
} from "../src/db";
import { CODE_CHANGES_ONLY, FakeClock, JOB_KIND } from "../src/core";
import { type WorkspacePrincipal } from "../src/workspace";
import {
  approveWork,
  createWorkSchedule,
  handleWorkRequest,
  reviseWork,
  runWorkScheduleOccurrence,
  saveAndStartWork,
  saveWork,
  startWork,
  updateWorkSchedule,
  WORK_PROPOSALS_PATH,
  workScheduleJobHandler,
  type SaveWorkInput,
  type StartActor,
} from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

test("repository access lists names without resolving them and requests secrets only for selected targets", async () => {
  const db = await openStore();
  const dir = scratchDirectory("paws-provider-");
  try {
    const calls: string[] = [];
    const provider = createProvider(async () => ({
      secrets: {
        async resolveAll(refs) {
          calls.push(...refs);
          const content = { secret: "synthetic-value", itemId: "demo", vaultId: "ci" };
          return { individualResponses: Object.fromEntries(refs.map((ref) => [ref, { content }])) };
        },
      },
      vaults: { list: async () => [] },
    }));
    const settings = pluginSettings(db, async () => "workspace", { installations: [provider] });
    const id = "secrets-provider:1password" as const;
    await settings.update("admin", id, 0, {
      vaults: [{ name: "ci", repositories: ["acme/widgets"] }],
    });
    const name = bindingName("workspace", id, "service-account-token", "1password-service-account");
    await db.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, "synthetic-account"), 0));
    const host = createExtensions(db, dir, [provider]);
    const file = {
      mainCommit: "a".repeat(40),
      vm: { packages: [] },
      secrets: {
        provider: id,
        values: {
          EXAMPLE: "op://ci/demo/key",
          OPT_IN: { ref: "op://ci/demo/user", for: ["agent" as const] },
        },
      },
    };
    const input = {
      workspaceId: "workspace",
      role: "implementer" as const,
      repository: "acme/widgets",
      itemId: "test",
      runId: "test",
      file,
      checks: false,
    };
    const view = await host.inspectRepository(input.workspaceId, input.repository, file);
    expect(view?.agent).toEqual(["OPT_IN"]);
    expect(JSON.stringify(view)).not.toContain("op://");
    expect(calls).toHaveLength(0);
    expect((await host.forRun(input)).runSecrets?.values).toEqual({ OPT_IN: "synthetic-value" });
    expect((await host.forRun({ ...input, checks: true })).runSecrets?.values).toEqual({
      EXAMPLE: "synthetic-value",
    });
    expect((await host.forRun({ ...input, role: "reviewer" })).runSecrets).toBeUndefined();
    expect(calls).toEqual(["op://ci/demo/user", "op://ci/demo/key"]);
    await expect(host.forRun({ ...input, repository: "acme/gadgets" })).rejects.toThrow(
      "Unable to resolve OPT_IN",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("signed event delivery checks the workspace binding, refuses tampering and stops when disabled", async () => {
  const store = await openStore();
  const dir = scratchDirectory("paws-event-");
  try {
    const source = sentry();
    const settings = pluginSettings(store, async () => "workspace", { installations: [source] });
    const id = "event-source:sentry";
    await settings.update("admin", id, 0, {
      organization: "acme",
      start_as: "ada",
      projects: { web: { repository: "acme/widgets", min_events: 2 } },
    });
    const name = bindingName("workspace", id, "client-secret", "sentry-client-secret");
    const key = "synthetic-test-string";
    await store.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, key), 0));
    const host = createExtensions(store, dir, [source]);
    const body = JSON.stringify({
      action: "created",
      data: {
        issue: { id: "124", level: "error", title: "Broke", count: "2", project: { slug: "web" } },
      },
    });
    const signature = createHmac("sha256", key).update(body).digest("hex");
    const send = (data: string) =>
      host.webhook(
        "workspace",
        "sentry",
        new Request("https://example.test", {
          method: "POST",
          body: data,
          headers: { "sentry-hook-signature": signature },
        }),
      );
    expect((await send(body + " ")).status).toBe(401);
    expect(await store.run((q) => proposedWorkSteps(q, "workspace"))).toHaveLength(0);
    expect((await send(body)).status).toBe(200);
    expect((await send(body)).status).toBe(200);
    expect(await store.run((q) => proposedWorkSteps(q, "workspace"))).toHaveLength(1);
    const disabled = PluginSwitch.parse({ id, enabled: false, expectedRevision: 0 });
    await store.transaction((q) => setWorkspacePluginSwitchSteps(q, ADA, disabled, Date.now()));
    expect((await send(body)).status).toBe(401);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("event intake serializes duplicate deliveries and applies the daily cap", async () => {
  const store = await openStore();
  const signal = {
    source: "event-source:fake",
    fingerprint: "failure",
    title: "Fix",
    repository: "acme/widgets",
    brief: "logs",
    links: [],
    occurredAtMs: 1000,
  };
  const deliver = (fingerprint: string) =>
    acceptSignal(
      store,
      "workspace",
      { start_as: "ada", max_per_day: 1 },
      { ...signal, fingerprint },
      1000,
    );
  expect((await Promise.all([deliver("a"), deliver("a")])).sort()).toEqual(["proposed", "repeat"]);
  expect(await deliver("b")).toBe("cap");
  const proposals = await store.run((q) => proposedWorkSteps(q, "workspace"));
  expect(proposals).toHaveLength(1);
  expect((await store.run((q) => workStartSteps(q, proposals[0]!.itemId)))?.needsApproval).toBe(
    true,
  );
}, 30000);
test("MCP refresh enforces a shared six-tool budget and cancelled calls return safely", async () => {
  const db = await openStore();
  const tool = mcp();
  const fake: AgentToolPlugin = {
    ...tool,
    async catalog(ctx) {
      const server = (await ctx.settings()) as { tools: string[] };
      return server.tools.map((name) => ({
        name,
        description: "read",
        access: "read",
        inputSchema: { type: "object" },
      }));
    },
    async call() {
      throw new Error("connection failed");
    },
  };
  const host = createExtensions(db, "/unused", [fake]);
  const settings = pluginSettings(db, async () => "workspace", { installations: [fake] });
  const servers = ["one", "two"].map((id) => ({
    id,
    url: "https://example.test/mcp",
    roles: ["implementer"],
    tools: ["a", "b", "c", "d"],
  }));
  await settings.update("admin", "agent-tool:mcp", 0, { servers });
  const input = {
    workspaceId: "workspace",
    itemId: "i",
    role: "implementer" as const,
    runId: "r",
    checks: false,
    repository: "acme/widgets",
    file: { vm: { packages: [] }, tools: ["agent-tool:mcp/one", "agent-tool:mcp/two"] },
  };
  expect((await host.forRun(input)).hostTools).toBeUndefined();
  const refresh = host.checks.get("agent-tool:mcp")!;
  expect((await refresh("workspace", AbortSignal.abort(), new Map())).state).toBe("limited");
  expect((await refresh("workspace", new AbortController().signal, new Map())).state).toBe(
    "working",
  );
  const result = await host.forRun(input);
  expect(result.hostTools?.definitions.map((t) => t.name)).toEqual([
    "one__a",
    "one__b",
    "one__c",
    "one__d",
    "two__a",
    "two__b",
  ]);
  expect(result.extensionNotes?.join(" ")).toContain("over budget");
  expect((await result.hostTools?.call("one__a", {}))?.isError).toBe(true);
  expect((await host.forRun(input)).hostTools?.definitions.map((t) => t.name)).toEqual([
    "two__a",
    "two__b",
    "two__c",
    "two__d",
  ]);
}, 30000);

test("tools are selected by the workspace and role and limited at the host bridge", async () => {
  const store = await openStore();
  const definition = definePlugin({
    kind: "agent-tool",
    name: "docs",
    apiVersion: 1,
    implementationVersion: "1",
    needs: [],
    settings: {
      schemaVersion: 1,
      scope: "workspace",
      schema: {
        type: "object",
        properties: { roles: { type: "array", items: { type: "string" } } },
      },
    },
  });
  const plugin: AgentToolPlugin = {
    definition,
    async tools() {
      return ["search", "search", "write"].map((name) => ({
        name,
        description: "Search",
        inputSchema: { type: "object" },
        access: name === "write" ? "write" : "read",
      }));
    },
    async call() {
      return { text: "answer" };
    },
  };
  const settings = pluginSettings(store, async () => "workspace", { installations: [plugin] });
  await settings.update("admin", "agent-tool:docs", 0, { roles: ["implementer"] });
  const extensions = createExtensions(store, "/unused", [plugin]);
  const input = {
    workspaceId: "workspace",
    repository: "acme/widgets",
    role: "implementer" as const,
    runId: "r",
    itemId: "i",
    checks: false,
    file: { vm: { packages: [] }, tools: ["agent-tool:docs", "agent-tool:unknown"] },
  };
  const { hostTools } = await extensions.forRun(input);
  expect(hostTools?.definitions.map((t) => t.name)).toEqual(["docs__search"]);
  expect((await hostTools?.call("docs__search", {}))?.text).toBe("answer");
  expect((await hostTools?.call("docs__write", {}))?.isError).toBe(true);
  expect((await extensions.forRun({ ...input, role: "reviewer" })).hostTools).toBeUndefined();
  expect(
    (await extensions.forRun({ ...input, file: { vm: { packages: [] } } })).hostTools,
  ).toBeUndefined();
}, 30000);
test("preview approval needs a live URL, the current head and workspace access", async () => {
  const db = await openStore();
  const result = await saveAndStartWork(db, request());
  if (!result.ok) throw new Error(result.refusal.message);
  const itemId = result.item.id,
    runId = "run",
    head = "a".repeat(40),
    url = "https://vm.example.test:20000/";
  const viewer = { ...ADA, sessionIds: [] };
  const approval = { itemId, runId, head, url };
  const now = Date.now();
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ currentRunId: runId }).where(eq(q.t.workItem.id, itemId)),
  );
  await db.transaction(function* (q) {
    yield* recordPreviewSteps(q, itemId, runId, { type: "preview", state: "ready", url }, 60, now);
    yield* recordPreviewSteps(
      q,
      itemId,
      runId,
      { type: "preview_review", checks: ["look"], head },
      60,
      now,
    );
  });
  expect(await db.run((q) => livePreviewSteps(q, itemId, runId, now + 3600000))).toBeNull();
  expect(await approvePreview(db, { ...viewer, workspaceId: "other" }, approval)).toBe(false);
  expect(await approvePreview(db, viewer, { ...approval, head: "b".repeat(40) })).toBe(false);
  expect(await approvePreview(db, viewer, { ...approval, url: url + "other" })).toBe(false);
  expect(await approvePreview(db, viewer, approval)).toBe(true);
  expect(await approvePreview(db, viewer, approval)).toBe(false);
  await db.transaction((q) =>
    recordPreviewSteps(q, itemId, runId, { type: "preview", state: "stopped" }, 60, now + 1000),
  );
  expect(await db.run((q) => livePreviewSteps(q, itemId, runId, now))).toBeNull();
  expect(await db.run((q) => previewApprovalsSteps(q, itemId, "task"))).toMatchObject([
    { checkId: "look", commit: head, approvedBy: "ada", url },
  ]);
}, 30000);

const ADA: StartActor = { workspaceId: "workspace", userId: "ada" };
const BO: StartActor = { workspaceId: "workspace", userId: "bo" };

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
        { id: "bo", linearUserId: "linear-bo", name: "Bo", email: "bo@example.test" },
        { id: "cy", linearUserId: "linear-cy", name: "Cy", email: "cy@example.test" },
      ]),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([
          member("ada", "admin"),
          member("bo", "member"),
          { ...member("cy", "member"), revokedAt: 5 },
        ]),
    (q) =>
      q.orm
        .insert(q.t.repositoryCatalog)
        .values([catalog("acme", "widgets"), catalog("acme", "gadgets")]),
  );
  return db;
}

function member(userId: string, role: string) {
  return {
    workspaceId: "workspace",
    userId,
    role,
    source: "linear",
    active: 1,
    checkedAt: 1,
  };
}

function catalog(owner: string, repo: string) {
  return {
    repository: `${owner}/${repo}`,
    owner,
    repo,
    remoteUrl: `https://github.com/${owner}/${repo}.git`,
    defaultBranch: "main",
    refreshedAt: 1,
  };
}

function request(overrides: Partial<SaveWorkInput> = {}): SaveWorkInput {
  return {
    actor: ADA,
    title: "Sort widgets by colour",
    brief: "Add a colour sort to the widget list.",
    acceptanceCriteria: "Grey sorts last.",
    repository: "acme/widgets",
    idempotencyKey: "form-token-1",
    now: 1_000,
    ...overrides,
  };
}

test("save stores a proposed item with its key and brief, and no session or queued run", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(saved.created).toBe(true);
  const { item, start } = saved;
  expect(item.state).toBe("proposed");
  expect(item.key).toMatch(/^PAWS-\d+$/);
  expect(item.pawsKey).toBe(item.key);
  expect(item.issue).toBeNull();
  expect(item.linearIssueId).toBeNull();
  expect(await db.run((q) => itemOwnerUserIdSteps(q, item.id))).toBeNull();
  expect(item.sessionId).toBe(item.id);
  expect(item.branchName).toBe(`paws/${item.key.toLowerCase()}`);
  expect(item.brief?.issue).toEqual({
    source: null,
    issueId: item.id,
    identifier: item.id,
    title: "Sort widgets by colour",
    description: "Add a colour sort to the widget list.",
    acceptanceCriteria: "Grey sorts last.",
  });
  expect(start).toMatchObject({
    proposedBy: "ada",
    repository: "acme/widgets",
    startedAt: null,
  });
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toBeNull();
  const jobs = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  expect(jobs).toEqual([]);
});

test("two calls with the same key create one work item", async () => {
  const db = await openStore();
  const [first, second] = await Promise.all([saveWork(db, request()), saveWork(db, request())]);
  if (!first.ok || !second.ok) throw new Error("save refused");
  expect(second.item.id).toBe(first.item.id);
  expect([first.created, second.created].sort()).toEqual([false, true]);
  const again = await saveAndStartWork(db, request({ title: "Something else" }));
  if (!again.ok) throw new Error(again.refusal.message);
  expect(again.item.id).toBe(first.item.id);
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(1);
  const other = await saveWork(db, request({ actor: { ...ADA, workspaceId: "elsewhere" } }));
  expect(other.ok).toBe(false);
});

test("createOnly refuses an existing key before starting that other item", async () => {
  const db = await openStore();
  const first = await saveWork(db, request());
  if (!first.ok) throw new Error(first.refusal.message);
  const refused = await saveAndStartWork(
    db,
    request({ createOnly: true, title: "Unrelated follow-up" }),
  );
  expect(!refused.ok && refused.refusal.reason).toBe("changed");
  const item = (await db.run((q) => getWorkItemSteps(q, first.item.id)))!;
  expect(item.state).toBe("proposed");
  expect(item.title).toBe("Sort widgets by colour");
  expect((await db.run((q) => workStartSteps(q, first.item.id)))?.startedAt).toBeNull();
});

test("a saved item started twice at the same moment gets one session and one queued run", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const [first, second] = await Promise.all([
    startWork(db, { actor: ADA, itemId: saved.item.id, now: 2_000 }),
    startWork(db, { actor: ADA, itemId: saved.item.id, now: 2_000 }),
  ]);
  if (!first.ok || !second.ok) throw new Error("start refused");
  expect([first.started, second.started].sort()).toEqual([false, true]);
  expect((await db.run((q) => acceptanceSnapshotSteps(q, saved.item.id)))?.scenarios).toEqual([
    { id: "scenario-1", text: "Grey sorts last." },
  ]);
  const item = (await db.run((q) => getWorkItemSteps(q, saved.item.id)))!;
  expect(item.state).toBe("queued");
  expect(item.sessionId).not.toBe(item.id);
  expect(item.sessionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(first.item.sessionId).toBe(item.sessionId);
  expect(second.item.sessionId).toBe(item.sessionId);
  const events = await db.run((q) => listWorkItemEventRowsSteps(q, item.id));
  expect(events.filter((event) => event.event === "work_started")).toHaveLength(1);
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toEqual({
    owner: "acme",
    repo: "widgets",
    remoteUrl: "https://github.com/acme/widgets.git",
  });
});

test("work that one member saves and another starts is owned by the member who started it", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request({ actor: BO }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, saved.item.id))).toBeNull();
  const started = await startWork(db, { actor: ADA, itemId: saved.item.id });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, saved.item.id))).toBe("ada");
  expect(started.start.proposedBy).toBe("bo");
  expect(started.start.startedBy).toBe("ada");
});

test("a start whose approval was given before the repository changed runs nothing", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request({ needsApproval: true }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  const unapproved = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!unapproved.ok && unapproved.refusal.reason).toBe("approval");

  const approved = await approveWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    version: saved.start.version,
  });
  expect(approved.ok).toBe(true);
  const revised = await reviseWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    repository: "acme/gadgets",
  });
  if (!revised.ok) throw new Error(revised.refusal.message);
  expect(revised.start.version).toBe(saved.start.version + 1);

  const stale = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!stale.ok && stale.refusal.reason).toBe("changed");
  const item = (await db.run((q) => getWorkItemSteps(q, saved.item.id)))!;
  expect(item.state).toBe("proposed");
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toBeNull();

  await approveWork(db, { actor: ADA, itemId: item.id, version: revised.start.version });
  const started = await startWork(db, { actor: ADA, itemId: item.id });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.started).toBe(true);
  expect((await db.run((q) => getWorkItemRepositorySteps(q, item.id)))?.repo).toBe("gadgets");
});

test("a start of a request that changed after the caller read it runs nothing", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  await reviseWork(db, { actor: ADA, itemId: saved.item.id, title: "Sort by hue" });
  const stale = await startWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    expectedVersion: saved.start.version,
  });
  expect(!stale.ok && stale.refusal.reason).toBe("changed");
});

test("a member starts work on any connected repository, and one that is not connected is refused", async () => {
  const db = await openStore();
  for (const repository of ["acme/widgets", "ACME/Gadgets"]) {
    const started = await saveAndStartWork(
      db,
      request({ actor: BO, repository, idempotencyKey: repository }),
    );
    if (!started.ok) throw new Error(started.refusal.message);
    expect(started.item.state).toBe("queued");
  }
  const refused = await saveAndStartWork(
    db,
    request({ actor: BO, repository: "acme/secret", idempotencyKey: "secret" }),
  );
  expect(!refused.ok && refused.refusal.reason).toBe("repository");
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(2);
});

test("the command refuses people who may not act", async () => {
  const db = await openStore();
  const revoked = await saveWork(
    db,
    request({ actor: { workspaceId: "workspace", userId: "cy" } }),
  );
  expect(!revoked.ok && revoked.refusal.reason).toBe("actor");
  const stranger = await saveWork(
    db,
    request({ actor: { workspaceId: "workspace", userId: "nobody" } }),
  );
  expect(!stranger.ok && stranger.refusal.reason).toBe("actor");
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const start = await startWork(db, {
    actor: { workspaceId: "workspace", userId: "cy" },
    itemId: saved.item.id,
  });
  expect(!start.ok && start.refusal.reason).toBe("actor");
});

test("an item with a source keeps the source's key and issue reference", async () => {
  const db = await openStore();
  const started = await saveAndStartWork(
    db,
    request({
      source: {
        provider: "fixture",
        externalId: "fixture-1",
        key: "FX-1",
        url: "https://issues.example.test/FX-1",
      },
    }),
  );
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.item.key).toBe("FX-1");
  expect(started.item.branchName).toBe("paws/fx-1");
  expect(started.item.issue?.url).toBe("https://issues.example.test/FX-1");
  expect(started.item.brief?.issue.source).toBe("fixture");
});

test("save then revise and start once", async () => {
  const db = await openStore();
  const bo = { ...BO, role: "member", authenticatedAt: 1, teamIds: [] } as WorkspacePrincipal;
  const ada = { ...ADA, role: "admin", authenticatedAt: 1, teamIds: [] } as WorkspacePrincipal;
  const post = (principal: WorkspacePrincipal, body: unknown) =>
    handleWorkRequest(
      new Request(`http://paws.test${WORK_PROPOSALS_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { store: db, principal },
    );
  const draft = {
    clientToken: "form-token-1",
    title: "Sort widgets",
    brief: "Add a colour sort.",
    acceptanceCriteria: "Grey sorts last.",
    repository: "acme/widgets",
  };
  const saved = await post(bo, draft);
  expect(saved!.status).toBe(201);
  const created = (await saved!.json()) as { itemId: string; key: string; version: number };
  expect(created.key).toMatch(/^PAWS-\d+$/);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.job)))).toEqual([]);
  expect((await db.run((q) => getWorkItemSteps(q, created.itemId)))?.state).toBe("proposed");
  expect(await db.run((q) => itemOwnerUserIdSteps(q, created.itemId))).toBeNull();
  expect((await post(bo, { ...draft, title: "Other" }))!.status).toBe(200);
  const revised = await post(bo, {
    itemId: created.itemId,
    version: 0,
    action: "revise",
    fields: { ...draft, title: "Sort widgets by hue", repository: "acme/gadgets" },
  });
  expect(revised!.status).toBe(200);
  expect(await revised!.json()).toMatchObject({
    itemId: created.itemId,
    key: created.key,
    version: 1,
  });
  const stale = {
    itemId: created.itemId,
    version: 0,
    action: "revise",
    fields: { title: "Stale" },
  };
  expect((await post(bo, stale))!.status).toBe(409);
  expect((await db.run((q) => getWorkItemSteps(q, created.itemId)))?.title).toBe(
    "Sort widgets by hue",
  );
  const start = { itemId: created.itemId, version: 1, action: "start" };
  expect((await post(ada, start))!.status).toBe(201);
  expect((await post(ada, start))!.status).toBe(200);
  const item = (await db.run((q) => getWorkItemSteps(q, created.itemId)))!;
  expect(item.state).toBe("queued");
  expect(await db.run((q) => itemOwnerUserIdSteps(q, created.itemId))).toBe("ada");
  const row = (await db.run((q) => q.all(q.orm.select().from(q.t.workStart))))[0]!;
  expect(row).toMatchObject({ proposedBy: "bo", startedBy: "ada" });
  const events = await db.run((q) => listWorkItemEventRowsSteps(q, created.itemId));
  expect(events.filter((event) => event.event === "work_started")).toHaveLength(1);
});

test("proposal priority survives reload", async () => {
  const db = await openStore();
  const first = await saveWork(db, request({ idempotencyKey: "proposal-first", now: 1_001 }));
  const second = await saveWork(db, request({ idempotencyKey: "proposal-second", now: 1_002 }));
  if (!first.ok || !second.ok) throw new Error("save refused");
  expect((await db.run((q) => proposedWorkSteps(q, "workspace"))).map((p) => p.itemId)).toEqual([
    first.item.id,
    second.item.id,
  ]);

  const ranked = await reviseWork(db, {
    actor: ADA,
    itemId: second.item.id,
    expectedVersion: second.start.version,
    proposedPriority: "high",
  });
  if (!ranked.ok) throw new Error(ranked.refusal.message);
  expect(ranked.item.proposedPriority).toBe("high");
  expect(ranked.start.version).toBe(1);
  const listed = await db.run((q) => proposedWorkSteps(q, "workspace"));
  expect(listed.map((p) => p.itemId)).toEqual([second.item.id, first.item.id]);
  expect(listed[0]).toMatchObject({
    itemId: second.item.id,
    proposedPriority: "high",
    proposedBy: "ada",
  });

  const cleared = await reviseWork(db, {
    actor: ADA,
    itemId: second.item.id,
    expectedVersion: ranked.start.version,
    proposedPriority: null,
  });
  if (!cleared.ok) throw new Error(cleared.refusal.message);
  expect(cleared.item.proposedPriority).toBeNull();
  const reloaded = await db.run((q) => proposedWorkSteps(q, "workspace"));
  expect(reloaded.map((p) => p.itemId)).toEqual([first.item.id, second.item.id]);
  expect(reloaded.find((p) => p.itemId === second.item.id)?.proposedPriority).toBe("normal");

  const started = await startWork(db, {
    actor: ADA,
    itemId: second.item.id,
    expectedVersion: cleared.start.version,
    now: 2_000,
  });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.started).toBe(true);
  const lateEdit = await reviseWork(db, {
    actor: ADA,
    itemId: second.item.id,
    expectedVersion: cleared.start.version,
    proposedPriority: "high",
  });
  expect(!lateEdit.ok && lateEdit.refusal.reason).toBe("not_proposed");
});

test("proposal priority edits keep proposer permission and approval checks", async () => {
  const db = await openStore();
  const saved = await saveWork(
    db,
    request({ actor: ADA, idempotencyKey: "proposal-ada", needsApproval: true }),
  );
  if (!saved.ok) throw new Error(saved.refusal.message);
  const unauthorized = await reviseWork(db, {
    actor: BO,
    itemId: saved.item.id,
    proposedPriority: "high",
  });
  expect(!unauthorized.ok && unauthorized.refusal.reason).toBe("actor");
  const approved = await approveWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    version: saved.start.version,
  });
  expect(approved.ok).toBe(true);
  const revised = await reviseWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    proposedPriority: "high",
  });
  if (!revised.ok) throw new Error(revised.refusal.message);
  expect(revised.start.version).toBe(saved.start.version + 1);
  const staleStart = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!staleStart.ok && staleStart.refusal.reason).toBe("changed");
});

async function scheduleFor(
  db: Db,
  saved: { item: { id: string }; start: { version: number } },
  overrides: Partial<Parameters<typeof createWorkSchedule>[1]> = {},
) {
  const result = await createWorkSchedule(db, {
    actor: ADA,
    itemId: saved.item.id,
    version: saved.start.version,
    frequency: "daily",
    localTime: "09:00",
    timeZone: "America/New_York",
    now: Date.UTC(2026, 11, 22, 12),
    ...overrides,
  });
  if (!result.ok) throw new Error(result.refusal.message);
  return result.schedule;
}

test("one proposal per local occurrence", async () => {
  const db = await openStore();
  const clock = new FakeClock(Date.UTC(2026, 9, 31, 12));
  const saved = await saveWork(db, request({ actor: ADA, now: clock.now() }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  const schedule = await scheduleFor(db, saved, { localTime: "01:30", now: clock.now() });
  expect(schedule.nextOccurrence).toBe(Date.UTC(2026, 10, 1, 5, 30));
  clock.advance(schedule.nextOccurrence! - clock.now());
  const crashed = await claimNextJob(db, {
    now: clock.now(),
    queues: [JOB_KIND.workSchedule],
    leaseMs: 60_000,
    workerId: "first",
  });
  clock.advance(Date.UTC(2026, 10, 1, 6, 30) - clock.now());
  const worker = new JobLoop(db, clock, { workerId: "second" });
  worker.register(
    JOB_KIND.workSchedule,
    workScheduleJobHandler(db, () => clock.now()),
  );
  expect((await worker.tick([JOB_KIND.workSchedule]))?.id).toBe(crashed?.id);
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  const proposal = items.find((item) => item.id !== saved.item.id)!;
  expect(items).toHaveLength(2);
  expect(proposal).toMatchObject({ state: "proposed", sessionId: proposal.id });
  expect(await db.run((q) => itemOwnerUserIdSteps(q, proposal.id))).toBeNull();
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.workStart)))).toContainEqual(
    expect.objectContaining({
      itemId: proposal.id,
      idempotencyKey: `schedule:${schedule.id}:2026-11-01`,
      needsApproval: 1,
      approvedBy: null,
      startedAt: null,
    }),
  );
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.run)))).toEqual([]);
  expect(
    (await runWorkScheduleOccurrence(db, { scheduleId: schedule.id, now: clock.now() })).status,
  ).toBe("skipped");
  const denied = await startWork(db, { actor: ADA, itemId: proposal.id, now: clock.now() });
  expect(!denied.ok && denied.refusal.reason).toBe("approval");
  const started = await startWork(db, {
    actor: ADA,
    itemId: proposal.id,
    now: clock.now(),
    fromDashboardProposals: true,
  });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, proposal.id))).toBe("ada");
});

test("paused, ended and disabled schedules save nothing and show why", async () => {
  const db = await openStore();
  const source = await saveWork(db, request());
  if (!source.ok) throw new Error(source.refusal.message);
  const schedule = await scheduleFor(db, source, { actor: BO });
  const due = schedule.nextOccurrence!;
  const change = (action: "pause" | "resume" | "end", now = due) =>
    updateWorkSchedule(db, { actor: BO, id: schedule.id, action, now });
  expect((await change("pause", due - 1_000)).ok).toBe(true);
  expect((await runWorkScheduleOccurrence(db, { scheduleId: schedule.id, now: due })).status).toBe(
    "skipped",
  );
  const resumed = await change("resume");
  if (!resumed.ok) throw new Error(resumed.refusal.message);
  expect(resumed.schedule.nextOccurrence).toBe(Date.UTC(2026, 11, 23, 14));
  expect((await runWorkScheduleOccurrence(db, { scheduleId: schedule.id, now: due })).status).toBe(
    "skipped",
  );
  const setActive = (active: number) =>
    db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workspaceMember)
          .set({ active })
          .where(eq(q.t.workspaceMember.userId, "bo")),
      ),
    );
  await setActive(0);
  expect(
    await runWorkScheduleOccurrence(db, {
      scheduleId: schedule.id,
      now: resumed.schedule.nextOccurrence!,
    }),
  ).toMatchObject({
    status: "refused",
    refusal: { reason: "actor" },
  });
  expect((await db.run((q) => workScheduleSteps(q, schedule.id)))?.failureReason).toBe(
    "Your Paws workspace membership is not active.",
  );
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toHaveLength(1);
  await setActive(1);
  expect((await change("end")).ok).toBe(true);
  expect(
    (await runWorkScheduleOccurrence(db, { scheduleId: schedule.id, now: due + 172_800_000 }))
      .status,
  ).toBe("skipped");
});

test("spring gap is skipped and stale job retries cannot consume the next date", async () => {
  const db = await openStore();
  const now = Date.UTC(2026, 2, 7, 18);
  const saved = await saveWork(db, request({ now }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  const schedule = await scheduleFor(db, saved, { now, localTime: "02:30" });
  expect(schedule.nextOccurrence).toBe(Date.UTC(2026, 2, 9, 6, 30));
  const due = schedule.nextOccurrence!;
  expect(
    (
      await runWorkScheduleOccurrence(db, {
        scheduleId: schedule.id,
        localDate: "2026-03-08",
        now: due,
      })
    ).status,
  ).toBe("skipped");
  const result = await Promise.all(
    [1, 2].map(() =>
      runWorkScheduleOccurrence(db, {
        scheduleId: schedule.id,
        localDate: "2026-03-09",
        now: due,
      }),
    ),
  );
  expect(result.map((r) => r.status).sort()).toEqual(["created", "skipped"]);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.run)))).toEqual([]);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toHaveLength(2);
});

test("a cancelled proposal does not start", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const { applyWorkItemEventSteps } = await import("../src/db");
  await db.transaction((q) => applyWorkItemEventSteps(q, saved.item.id, "cancel"));
  const start = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!start.ok && start.refusal.reason).toBe("not_proposed");
});

test("a saved question can't start or repeat until its request is rewritten as a code change", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const itemId = saved.item.id;
  const question = (q: Q) =>
    q.orm.update(q.t.workStart).set({ mode: "answer" }).where(eq(q.t.workStart.itemId, itemId));
  const schedule = await scheduleFor(db, saved);
  await seed(db, question, (q) => q.orm.update(q.t.workSchedule).set({ mode: "answer" }));
  const refused = { ok: false, refusal: { message: CODE_CHANGES_ONLY } };
  const start = () => startWork(db, { actor: ADA, itemId, now: 2_000 });

  expect(await start()).toMatchObject(refused);
  expect(
    await createWorkSchedule(db, {
      ...{ actor: ADA, itemId, version: saved.start.version, frequency: "daily" },
      ...{ localTime: "10:00", timeZone: "UTC", now: 2_000 },
    }),
  ).toMatchObject(refused);
  expect(
    await runWorkScheduleOccurrence(db, {
      scheduleId: schedule.id,
      now: schedule.nextOccurrence!,
    }),
  ).toEqual({ status: "ended", scheduleId: schedule.id });
  expect(await db.run((q) => workScheduleSteps(q, schedule.id))).toMatchObject({
    state: "ended",
    nextOccurrence: null,
  });

  const revise = (patch: object) => reviseWork(db, { actor: ADA, itemId, now: 2_000, ...patch });
  expect(await revise({ title: "Sort widgets", proposedPriority: "high" })).toMatchObject({
    ok: true,
  });
  expect(await start()).toMatchObject(refused);
  expect(await revise({ brief: "Add a sort by size to the widget list." })).toMatchObject({
    ok: true,
  });
  expect(await start()).toMatchObject({ ok: true });
});
