import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { generateKeyPairSync } from "node:crypto";
import {
  beginImplementRun,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  recordRunnerCapacity,
  recordRunnerHostStatus,
} from "../src/db";
import { createConsultations, type ConsultRequest } from "../src/runner-backend";
import { createRunnerHelpers } from "../src/runner-helpers";
import { createRunnerPlacement } from "../src/runner-placement";
import { MINIMUM_RUNNER_VERSION } from "../src/runner-protocol";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { seed, signInFixtureRunner } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const COMMIT = "a".repeat(40);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function setup() {
  const { db, close } = await tempStore();
  cleanup.push(close);
  const T0 = Date.now();
  const user = (name: string) =>
    putWorkspaceUser(db, { id: workspaceId(), linearUserId: name, name, email: "a@acme.test" });
  const ownerId = await user("owner");
  const otherId = await user("other");
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org-acme",
    name: "Acme",
    userId: ownerId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org-acme", T0)),
    now: T0,
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: workspace.id,
      userId: otherId,
      role: "member",
      source: "manual",
      active: 1,
      checkedAt: T0,
    }),
  );
  for (const [id, owner, agent] of [
    ["own-spare", ownerId, "claude"],
    ["holder", ownerId, "claude"],
    ["other-member", otherId, "codex"],
  ] as const) {
    await seed(db, (q) =>
      q.orm.insert(q.t.runner).values({
        id,
        workspaceId: workspace.id,
        ownerUserId: owner,
        name: id,
        status: "active",
        createdAt: T0,
        lastSeenAt: T0,
      }),
    );
    await recordRunnerCapacity(db, id, 1, 1, 2);
    await recordRunnerHostStatus(db, id, { runnerVersion: MINIMUM_RUNNER_VERSION.join(".") }, T0);
    await signInFixtureRunner(db, id, agent);
  }
  const [itemId, session] = ["plan-item", "ses-plan"];
  await insertQueuedItem(db, { id: itemId, now: T0, sessionKey: session });
  await recordLinearInstallation(db, {
    organizationId: "org-acme",
    oauthClientId: "app",
    appUserId: "paws-app",
    sessionId: session,
    teamId: "team-acme",
    observedAtMs: T0,
  });
  const { run } = await beginImplementRun(db, itemId, T0);
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ ownerUserId: ownerId, state: "running" })
        .where(eq(q.t.workItem.id, itemId)),
    (q) => q.orm.insert(q.t.workItemTask).values({ itemId, mode: "plan", planScope: "project" }),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId: "holder",
        workspaceId: workspace.id,
        generation: 1,
        runnerFence: 0,
        commandId: "plan-task",
        leaseUntil: T0 + 3_600_000,
      }),
  );
  const helpers = createRunnerHelpers({
    store: db,
    keyId: "acme",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    repositoryAccess: {
      github: {
        mintInstallationToken: async ({ repository }) => ({
          token: "fake-token",
          expiresAt: Date.now() + 3_600_000,
          repository,
        }),
      },
      installationForRepository: async () => "installation-1",
    },
  });
  const consultations = createConsultations({
    store: db,
    helpers,
    placement: createRunnerPlacement({ store: db }),
    defaultCommit: async () => COMMIT,
    pollIntervalMs: 1,
  });
  const helperRows = () => db.run((q) => q.all(q.orm.select().from(q.t.runnerHelper)));
  const workRows = () => db.run((q) => q.all(q.orm.select().from(q.t.runnerWork)));
  const request = (overrides: Partial<ConsultRequest> = {}): ConsultRequest => ({
    itemId,
    runId: run.id,
    agent: "claude",
    prompt: "How would you split this idea into issues?",
    repositories: ["acme/app", "acme/app"],
    ...overrides,
  });
  const dispatched = async () => {
    const row = (await waitFor(async () => (await helperRows())[0], { what: "a helper" }))!;
    return { row, command: (await helpers.current(row.id)).command };
  };
  const credential = (id: string, repository: string) =>
    helpers.fetch(
      new Request(`http://paws/v1/helper-commands/${id}/repository-credential`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repository }),
      }),
      "holder",
    );
  return {
    db,
    helpers,
    consultations,
    helperRows,
    workRows,
    request,
    dispatched,
    credential,
    itemId,
    session,
  };
}

test("a consultation runs as a consult helper on the session's runner and returns its answer", async () => {
  const f = await setup();
  const work = await f.workRows();
  const pending = f.consultations.consult(f.request());
  const { row, command } = await f.dispatched();
  expect(row.sessionId).toBe(f.session);
  expect(command).toMatchObject({
    runnerId: "holder",
    purpose: "consult",
    repositories: ["acme/app"],
  });
  expect(command).not.toHaveProperty("tools");
  const granted = await f.credential(row.id, "acme/app");
  expect(await granted!.json()).toMatchObject({ commit: COMMIT, branch: null });
  expect((await f.credential(row.id, "acme/other"))!.status).toBe(403);
  await f.helpers.acknowledge("holder", row.id);
  await f.helpers.submit("holder", {
    executionId: "01K9ACME00000000000000000A",
    commandId: row.id,
    role: "implementer",
    stopReason: "end_turn",
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    ...(command.account ? { account: command.account } : {}),
    text: "  Split it in three.  ",
  });
  expect(await pending).toEqual({ answer: "Split it in three." });
  expect((await f.helperRows())[0]!.endedAt).toEqual(expect.any(Number));
  expect(await f.workRows()).toEqual(work);
});

test("no own runner offers the agent: agent_unavailable and nothing is dispatched", async () => {
  const f = await setup();
  expect(await f.consultations.consult(f.request({ agent: "codex" }))).toEqual({
    refused: "agent_unavailable",
  });
  expect(await f.helperRows()).toEqual([]);
});

test("cancelling the item mid-consultation ends the helper and returns cancelled", async () => {
  const f = await setup();
  const pending = f.consultations.consult(f.request());
  const { row } = await f.dispatched();
  await seed(f.db, (q) =>
    q.orm.update(q.t.workItem).set({ cancelRequested: 1 }).where(eq(q.t.workItem.id, f.itemId)),
  );
  expect(await pending).toEqual({ refused: "cancelled" });
  expect((await f.helperRows())[0]).toMatchObject({ id: row.id, endedAt: expect.any(Number) });
});

test("a helper not picked up before the caller's deadline returns not_started", async () => {
  const f = await setup();
  const deadline = new AbortController();
  const pending = f.consultations.consult(f.request({ signal: deadline.signal }));
  await f.dispatched();
  deadline.abort(new DOMException("deadline", "TimeoutError"));
  expect(await pending).toEqual({ refused: "not_started" });
  expect((await f.helperRows())[0]!.endedAt).toEqual(expect.any(Number));
});
