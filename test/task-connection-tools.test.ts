import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { RunAgentOptions } from "../src/acp";
import { openConnections } from "../src/connections";
import { FakeClock } from "../src/core";
import { JobLoop, OutboxDispatcher, bindWorkItemRepository, getWorkItem, type Db } from "../src/db";
import { createFakeTracker } from "../src/linear";
import { openToolGrants, type GrantDestination } from "../src/tool-grants";
import { openToolRegistry, type RegistryTool } from "../src/tool-registry";
import { validHostToolDefinitions } from "./host-tool-definitions";
import { insertWorkItemSteps, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { connectionToolsFor } from "../src/loop/connection-tools";
import { Orchestrator } from "../src/loop/orchestrator";

const SECRET = "sk-SENTINEL-task-connection-tools";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const repository = { owner: "acme", repo: "widgets", remoteUrl: "https://example.com/acme.git" };

async function world() {
  const { db, close } = await tempStore();
  cleanup.push(close);
  await withoutForeignKeys(db);
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "w1", linearOrganizationId: "org-1", name: "Acme", createdAt: 0 }),
    );
    for (const id of ["maya", "leo"]) {
      yield* q.exec(
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id, linearUserId: `lin-${id}`, name: id, email: `${id}@acme.test` }),
      );
      yield* q.exec(
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "w1",
          userId: id,
          role: "member",
          source: "linear",
          active: 1,
          checkedAt: 0,
        }),
      );
    }
    yield* q.exec(
      q.orm
        .insert(q.t.linearSession)
        .values({ sessionId: "s1", organizationId: "org-1", createdAt: 0 }),
    );
    yield* insertWorkItemSteps(q, "item");
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ state: "running", sessionKey: "s1", ownerUserId: "maya", currentRunId: "run-1" })
        .where(eq(q.t.workItem.id, "item")),
    );
  });
  const flag = { on: true };
  const enabled = async () => flag.on;
  const home = mkdtempSync(join(tmpdir(), "paws-task-tools-"));
  const connections = openConnections({ db, secretsDir: join(home, "secrets"), enabled });
  const grants = openToolGrants({ db, connections, enabled });
  const connection = await connections.connect(
    { workspaceId: "w1", memberId: null },
    {
      provider: "sentry",
      identityKind: "provider_key",
      endpoint: "https://sentry.example/api",
      secret: { accessToken: SECRET, refreshToken: null, expiresAt: null },
      actorId: null,
    },
  );
  const state = { calls: 0, during: async () => {} };
  const tool: RegistryTool = {
    operation: "sentry.get_issue",
    description: "Reads one Sentry issue.",
    inputSchema: {
      type: "object",
      properties: { issue: { type: "string" } },
      required: ["issue"],
      additionalProperties: false,
    },
    resource: (args) => (typeof args.issue === "string" ? args.issue : null),
    origin: "https://sentry.example",
    fields: ["id", "title"],
    async invoke({ args, credential }) {
      state.calls++;
      await state.during();
      const token = credential.kind === "secret" ? credential.accessToken : "";
      return { id: args.issue, title: `Checkout timeouts ${token}`, email: "maya@acme.test" };
    },
  };
  const registry = openToolRegistry({
    grants,
    connections,
    enabled,
    sources: [{ id: "sentry", tools: () => [tool] }],
  });
  const grant = (destination: GrantDestination) =>
    grants.grant("w1", {
      connectionId: connection.id,
      destination,
      operation: "sentry.get_issue",
      resource: "PAWS-1",
      modelProvider: "runner",
    });
  const clock = { now: 1_000 };
  const bind = (surface: "planning" | "code", runId = "run-1") =>
    connectionToolsFor({
      tools: { registry, grants },
      store: db,
      itemId: "item",
      runId,
      surface,
      taken: ["list_repositories"],
      now: () => clock.now,
      lifetimeMs: 60_000,
    });
  const setItem = (values: Partial<{ ownerUserId: string | null; currentRunId: string }>) =>
    db.run((q) =>
      q.exec(q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, "item"))),
    );
  return { db, home, flag, grants, registry, grant, bind, setItem, clock, state };
}

const ask = { issue: "PAWS-1" };

test("a connector granted for planning is offered to planning and not to code", async () => {
  const w = await world();
  await w.grant("planning");
  const planning = await w.bind("planning");
  expect(planning?.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  expect(validHostToolDefinitions(planning!.definitions)).toBe(true);
  const answer = await planning!.call("sentry_get_issue", ask);
  expect(answer.isError).toBeUndefined();
  expect(JSON.parse(answer.text)).toEqual({ id: "PAWS-1", title: "Checkout timeouts [redacted]" });
  expect(planning!.dependencies()).toHaveLength(1);
  expect(await w.bind("code")).toBeUndefined();
});

test("a connector granted for code is offered to code and not to planning", async () => {
  const w = await world();
  await w.grant("code");
  const code = await w.bind("code");
  expect((await code!.call("sentry_get_issue", ask)).isError).toBeUndefined();
  expect(await w.bind("planning")).toBeUndefined();
});

test("the runner gets no key: definitions and answers carry no secret", async () => {
  const w = await world();
  await w.grant("code");
  const code = (await w.bind("code"))!;
  const answer = await code.call("sentry_get_issue", ask);
  expect(JSON.stringify(code.definitions)).not.toContain(SECRET);
  expect(answer.text).not.toContain(SECRET);
  expect(answer.text).not.toContain("maya@acme.test");
});

test("a changed owner, a stale run or an expired command stops the call before it runs", async () => {
  const w = await world();
  await w.grant("code");
  const code = (await w.bind("code"))!;
  await w.setItem({ ownerUserId: "leo" });
  expect(await code.call("sentry_get_issue", ask)).toEqual({
    text: "This task changed owner or is no longer running.",
    isError: true,
  });
  await w.setItem({ ownerUserId: "maya", currentRunId: "run-2" });
  expect((await code.call("sentry_get_issue", ask)).isError).toBe(true);
  await w.setItem({ currentRunId: "run-1" });
  w.clock.now += 60_000;
  expect(await code.call("sentry_get_issue", ask)).toEqual({
    text: "These tools expired with this command.",
    isError: true,
  });
  expect(w.state.calls).toBe(0);
});

test("a revoked grant stops the next call, and a revocation during a call withholds its answer", async () => {
  const w = await world();
  const row = await w.grant("code");
  const code = (await w.bind("code"))!;
  w.state.during = async () => {
    await w.grants.revoke("w1", row.id);
  };
  expect(await code.call("sentry_get_issue", ask)).toEqual({
    text: "Paws withheld the answer because access to it changed.",
    isError: true,
  });
  expect(code.dependencies()).toEqual([]);
  expect((await code.call("sentry_get_issue", ask)).isError).toBe(true);
  expect(w.state.calls).toBe(1);
});

test("an item without an active owner gets no connection tools", async () => {
  const w = await world();
  await w.grant("code");
  await w.setItem({ ownerUserId: null });
  expect(await w.bind("code")).toBeUndefined();
  await w.setItem({ ownerUserId: "maya" });
  expect(await w.bind("code", "run-other")).toBeUndefined();
});

test("with the switch off no connection tools are offered", async () => {
  const w = await world();
  await w.grant("code");
  await w.grant("planning");
  w.flag.on = false;
  expect(await w.bind("code")).toBeUndefined();
  expect(await w.bind("planning")).toBeUndefined();
});

test("parallel calls run one at a time, so each releases only its own dependencies", async () => {
  const w = await world();
  await w.grant("code");
  const code = (await w.bind("code"))!;
  const seen = { inFlight: 0, most: 0 };
  w.state.during = async () => {
    seen.inFlight++;
    seen.most = Math.max(seen.most, seen.inFlight);
    await Promise.resolve();
    seen.inFlight--;
  };
  const answers = await Promise.all([
    code.call("sentry_get_issue", ask),
    code.call("sentry_get_issue", ask),
  ]);
  expect(answers.map((answer) => answer.isError)).toEqual([undefined, undefined]);
  expect(seen.most).toBe(1);
  expect(code.dependencies()).toHaveLength(2);
});

async function implementerTools(w: Awaited<ReturnType<typeof world>>, withTools: boolean) {
  await bindWorkItemRepository(w.db as Db, "item", repository);
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    store: w.db,
    jobs: new JobLoop(w.db, clock),
    outbox: new OutboxDispatcher(w.db, clock),
    clock,
    pawsRoot: w.home,
    tracker: createFakeTracker(),
    repositories: [repository],
    ...(withTools ? { connectionTools: { registry: w.registry, grants: w.grants } } : {}),
  }) as unknown as {
    shutdown(): Promise<void>;
    trustedRunInputs(
      item: unknown,
      input: Pick<RunAgentOptions, "role" | "runId" | "worktreePath" | "readOnly">,
    ): Promise<{ hostTools?: RunAgentOptions["hostTools"] }>;
  };
  const result = await orchestrator.trustedRunInputs((await getWorkItem(w.db, "item"))!, {
    role: "implementer",
    runId: "run-1",
    worktreePath: tmpdir(),
    readOnly: false,
  });
  await orchestrator.shutdown();
  return (result.hostTools?.definitions ?? []).map((tool) => tool.name);
}

test("a code turn adds granted tools after Paws' own, and nothing changes with the switch off", async () => {
  const w = await world();
  await w.grant("code");
  const before = await implementerTools(w, false);
  const after = await implementerTools(w, true);
  expect(after).toEqual([...before, "sentry_get_issue"]);
  w.flag.on = false;
  expect(await implementerTools(w, true)).toEqual(before);
});

type Publishing = {
  shutdown(): Promise<void>;
  trustedRunInputs(
    item: unknown,
    input: Pick<RunAgentOptions, "role" | "runId" | "worktreePath" | "readOnly">,
  ): Promise<{ hostTools?: RunAgentOptions["hostTools"] }>;
  publishForMerge(item: unknown, run: { payload: unknown; jobId: number }): Promise<unknown>;
  pullRequestHook(item: unknown): { update(draft: { title: string; body: string }): Promise<void> };
};

/** A code turn that may read the tool, then the publication step on the same orchestrator. */
async function publishAfterTurn(
  w: Awaited<ReturnType<typeof world>>,
  turn: (tools: RunAgentOptions["hostTools"]) => Promise<void>,
  withTools = true,
) {
  await bindWorkItemRepository(w.db as Db, "item", repository);
  const clock = new FakeClock(1_000);
  const rechecks: string[] = [];
  const grants = {
    ...w.grants,
    recheck: (...args: Parameters<typeof w.grants.recheck>) => {
      rechecks.push(args[2]);
      return w.grants.recheck(...args);
    },
  };
  const orchestrator = new Orchestrator({
    store: w.db,
    jobs: new JobLoop(w.db, clock),
    outbox: new OutboxDispatcher(w.db, clock),
    clock,
    pawsRoot: w.home,
    tracker: createFakeTracker(),
    repositories: [repository],
    ...(withTools ? { connectionTools: { registry: w.registry, grants } } : {}),
  }) as unknown as Publishing;
  const inputs = await orchestrator.trustedRunInputs((await getWorkItem(w.db, "item"))!, {
    role: "implementer",
    runId: "run-1",
    worktreePath: tmpdir(),
    readOnly: false,
  });
  await turn(inputs.hostTools);
  const draft = await orchestrator
    .pullRequestHook((await getWorkItem(w.db, "item"))!)
    .update({ title: "Checkout timeouts", body: "From Sentry." })
    .then(
      () => "saved",
      (error: Error) => error.message,
    );
  await w.setItem({ state: "merge_queue" } as never);
  const published = await orchestrator
    .publishForMerge((await getWorkItem(w.db, "item"))!, {
      payload: {},
      jobId: 1,
    })
    .catch((error: Error) => ({ thrown: error.message }));
  await orchestrator.shutdown();
  return { published, rechecks, draft };
}

const PAST_THE_GATE = { thrown: "Linear execution changes are still being reconciled" };

const readIssue = async (tools: RunAgentOptions["hostTools"]) => {
  expect((await tools!.call("sentry_get_issue", ask)).isError).toBeUndefined();
};

test("a code grant revoked after the turn read it withholds the pull request", async () => {
  const w = await world();
  const row = await w.grant("code");
  const { published } = await publishAfterTurn(w, async (tools) => {
    await readIssue(tools);
    await w.grants.revoke("w1", row.id);
  });
  expect(published).toMatchObject({ kind: "failed", reason: "connection_access" });
});

test("a fresh worker withholds the saved work, and granting the same access again releases it", async () => {
  const w = await world();
  const row = await w.grant("code");
  const read = await publishAfterTurn(w, readIssue);
  expect(read.published).toEqual(PAST_THE_GATE);
  expect(read.draft).toBe("saved");
  await w.grants.revoke("w1", row.id);
  // A new orchestrator has nothing in memory: the reads come from the store.
  const recovered = await publishAfterTurn(w, async () => {});
  expect(recovered.published).toMatchObject({ kind: "failed", reason: "connection_access" });
  expect(recovered.draft).toContain("Paws withheld this work");
  await w.grant("code");
  const granted = await publishAfterTurn(w, async () => {});
  expect(granted.published).toEqual(PAST_THE_GATE);
  expect(granted.draft).toBe("saved");
});

test("a turn whose read is still granted, or that read nothing, publishes as before", async () => {
  const w = await world();
  await w.grant("code");
  // This fixture's delegation was never reconciled: getting past the gate ends there.
  const before = await publishAfterTurn(w, async () => {}, false);
  expect(before.published).toEqual(PAST_THE_GATE);
  const unread = await publishAfterTurn(w, async () => {});
  expect(unread).toEqual({ published: before.published, rechecks: [], draft: "saved" });
  const read = await publishAfterTurn(w, readIssue);
  expect(read.published).toEqual(before.published);
  expect(read.rechecks).toEqual(["publication", "publication", "publication"]);
});

test("switching Slack agent off withholds read work, and with it off no recheck runs", async () => {
  const w = await world();
  await w.grant("code");
  const midRun = await publishAfterTurn(w, async (tools) => {
    await readIssue(tools);
    w.flag.on = false;
  });
  expect(midRun.published).toMatchObject({ kind: "failed", reason: "connection_access" });
  const fresh = await world();
  await fresh.grant("code");
  fresh.flag.on = false;
  const off = await publishAfterTurn(fresh, async (tools) => {
    expect(tools?.definitions.map((tool) => tool.name)).not.toContain("sentry_get_issue");
  });
  expect(off.published).toEqual(PAST_THE_GATE);
  expect(off.rechecks).toEqual([]);
});
