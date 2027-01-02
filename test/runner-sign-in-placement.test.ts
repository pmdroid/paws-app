import { afterEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { RunnerCapacityWait, UserFacingError } from "../src/core";
import {
  bindAgentAccount,
  bindLinearSessionTask,
  consumeWorkspaceBootstrap,
  createAgentAccount,
  insertQueuedItem,
  recordAccountObservation,
  putWorkspaceUser,
  recordLinearInstallation,
  writeAgentAuthSteps,
} from "../src/db";
import {
  createRunnerPlacement,
  itemOwnerHasEligibleRunnerSteps,
  type PlacementRequest,
} from "../src/runner-placement";
import { createAgentPlaces, NoRunnerError } from "../src/executions";
import { unchangingErrorQuestion } from "../src/loop/unchanging-error";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import {
  currentRunnerHost,
  offerFixtureModels,
  reportFixtureBindings,
  seed,
  seedCredential,
} from "./pglite-fixtures";
import { tempStore } from "./pglite";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function acme() {
  const { db, close } = await tempStore();
  open.push(close);
  const now = Date.now();
  const ada = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "ada",
    name: "Ada",
    email: "ada@acme.test",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "acme-org",
    name: "Acme",
    userId: ada,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "acme-org", now)),
    now,
  });
  await recordLinearInstallation(db, {
    organizationId: "acme-org",
    oauthClientId: "app-client",
    appUserId: "app",
    sessionId: "session",
    teamId: "team",
    observedAtMs: now,
  });
  const item = await insertQueuedItem(db, { id: "item", now, sessionKey: "session" });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "ada" });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ ownerUserId: ada }).where(eq(q.t.workItem.id, item.id)),
  );
  for (const id of ["acme-1", "acme-2"])
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runner).values({
          isolation: "issue_vm",
          id,
          workspaceId: workspace.id,
          ownerUserId: ada,
          name: id,
          status: "active",
          createdAt: now,
          lastSeenAt: now,
        }),
      (q) =>
        q.orm.insert(q.t.runnerAgentPolicy).values([
          { runnerId: id, agent: "claude" },
          { runnerId: id, agent: "codex" },
        ]),
      (q) => currentRunnerHost(q, id, now),
    );
  for (const id of ["acme-1", "acme-2"]) await offerFixtureModels(db, id, "claude", ["opus"]);
  const placement = createRunnerPlacement({ store: db, now: () => now });
  const place = async (request: Partial<PlacementRequest> = {}) => {
    const rejected: { runnerId: string; reason: string; until?: number }[] = [];
    const placed = await placement.candidates({
      itemId: item.id,
      profile: { agent: "claude", model: "opus" },
      role: "implementer",
      purpose: "work",
      onRejected: ({ runnerId, detail: reason, until }) =>
        rejected.push({ runnerId, reason, ...(until === undefined ? {} : { until }) }),
      ...request,
    });
    return { placed, rejected };
  };
  const createAccount = async () => {
    const account = await createAgentAccount(db, {
      ownerUserId: ada,
      workspaceId: workspace.id,
      agent: "claude",
      now,
    });
    await seedCredential(db, account.id, "claude", now);
    return account;
  };
  const bind = async (runnerId: string, accountId: string) => {
    const binding = await bindAgentAccount(db, {
      userId: ada,
      workspaceId: workspace.id,
      runnerId,
      accountId,
      now,
    });
    await reportFixtureBindings(db, workspace.id, runnerId, now);
    return binding;
  };
  return { db, now, workspaceId: workspace.id, item, placement, place, createAccount, bind };
}

test("healthy bindings work without local sign-in; expired and full accounts are refused", async () => {
  const f = await acme();
  const account = await f.createAccount();
  const bindings = await Promise.all(
    ["acme-1", "acme-2"].map((runnerId) => f.bind(runnerId, account.id)),
  );
  await recordAccountObservation(f.db, {
    bindingId: bindings[0]!.id,
    state: "auth_required",
    source: "result",
    sourceId: "expired",
    observedAt: f.now,
    now: f.now,
  });
  await seed(f.db, (q) => q.orm.update(q.t.agentAccount).set({ concurrency: 1 }));
  const admission = createRunnerPlacement({ store: f.db, now: () => f.now });
  const request = {
    itemId: f.item.id,
    profile: { agent: "claude" as const, model: "opus" },
    role: "implementer" as const,
    purpose: "work" as const,
  };
  await seed(f.db, (q) => q.orm.delete(q.t.runnerAgentPolicy));
  const { placed, rejected } = await f.place();
  expect(placed).toEqual([
    {
      id: "acme-2",
      workspaceId: f.workspaceId,
      account: {
        accountId: account.id,
        bindingId: bindings[1]!.id,
        named: true,
      },
    },
  ]);
  expect(rejected).toEqual([{ runnerId: "acme-1", reason: "sign-in expired" }]);
  await seed(f.db, (q) =>
    q.orm.insert(q.t.runnerCommand).values({
      id: "cmd",
      runnerId: "acme-2",
      kind: "run",
      envelope: {},
      expiresAt: f.now + 3_600_000,
    }),
  );
  const start = (placement = f.placement, commandId = "cmd") =>
    f.db.transaction((q) =>
      placement.startedSteps(q, {
        commandId,
        runnerId: "acme-2",
        itemId: f.item.id,
        profile: { agent: "claude", model: "opus" },
        account: placed[0]!.account!,
        role: "implementer",
        purpose: "work",
        startedAt: f.now,
      }),
    );
  await start();
  expect(
    await f.db.run((q) =>
      q.all(
        q.orm
          .select({
            runnerId: q.t.runnerExecutionUsage.runnerId,
            revision: q.t.runnerExecutionUsage.accountPolicyRevision,
            fallback: q.t.runnerExecutionUsage.accountFallback,
          })
          .from(q.t.runnerExecutionUsage),
      ),
    ),
  ).toEqual([{ runnerId: "acme-2", revision: null, fallback: null }]);
  await admission.candidates(request);
  await seed(f.db, (q) =>
    q.orm.insert(q.t.runnerCommandAccount).values({
      commandId: "cmd",
      workspaceId: f.workspaceId,
      runnerId: "acme-2",
      agent: "claude",
      accountId: account.id,
      bindingId: bindings[1]!.id,
      named: 1,
      recordedAt: f.now,
    }),
  );
  const disabled = await f.createAccount();
  await f.bind("acme-2", disabled.id);
  await seed(f.db, (q) =>
    q.orm.update(q.t.agentAccount).set({ enabled: 0 }).where(eq(q.t.agentAccount.id, disabled.id)),
  );
  expect((await f.place()).rejected).toContainEqual({
    runnerId: "acme-2",
    reason: "account at its concurrency limit",
  });
  await expect(start(admission, "blocked")).rejects.toThrow("concurrency");
});

test("a missing owner credential takes precedence over runner setup", async () => {
  const f = await acme();
  const result = await f.place();
  expect(result.placed).toEqual([]);
  expect(result.rejected).toEqual([
    { runnerId: "acme-1", reason: "agent-not-signed-in" },
    { runnerId: "acme-2", reason: "agent-not-signed-in" },
  ]);
  expect(
    await f.placement.setupNeed!({
      itemId: f.item.id,
      purpose: "work",
      role: "implementer",
      profile: { agent: "claude" },
    }),
  ).toMatchObject({ reason: "no-agent-account", agent: "claude" });
  expect(
    await f.db.run((q) =>
      itemOwnerHasEligibleRunnerSteps(q, {
        itemId: f.item.id,
        agent: "claude",
        now: f.now,
      }),
    ),
  ).toBe("no-agent-account");
});

test("an expired sign-in asks the owner to sign in again unless another account is healthy", async () => {
  const f = await acme();
  const work = await f.createAccount();
  for (const runnerId of ["acme-1", "acme-2"]) await f.bind(runnerId, work.id);
  await f.db.transaction((q) =>
    writeAgentAuthSteps(
      q,
      work.id,
      JSON.stringify({ health: "auth-expired", version: 1, failures: 1 }),
    ),
  );
  const request = {
    itemId: f.item.id,
    purpose: "work" as const,
    role: "implementer" as const,
    profile: { agent: "claude" as const },
  };
  expect((await f.place()).rejected).toEqual([
    { runnerId: "acme-1", reason: "sign-in expired" },
    { runnerId: "acme-2", reason: "sign-in expired" },
  ]);
  expect(await f.placement.setupNeed!(request)).toEqual({
    reason: "sign-in-expired",
    agent: "claude",
  });
  const spare = await f.createAccount();
  await f.bind("acme-2", spare.id);
  expect((await f.place()).placed.map((runner) => runner.id)).toEqual(["acme-2"]);
  expect(await f.placement.setupNeed!(request)).toBeNull();
});

for (const state of ["exhausted", "restricted"] as const)
  test(state + " survives another disabled binding", async () => {
    const f = await acme();
    for (const disabled of [false, true]) {
      const account = await f.createAccount();
      const binding = await f.bind("acme-1", account.id);
      if (disabled)
        await seed(f.db, (q) =>
          q.orm
            .update(q.t.agentAccount)
            .set({ enabled: 0 })
            .where(eq(q.t.agentAccount.id, account.id)),
        );
      else
        await recordAccountObservation(f.db, {
          bindingId: binding.id,
          state,
          resetsAt: f.now + 60_000,
          source: "result",
          sourceId: state,
          observedAt: f.now,
          now: f.now,
        });
    }
    const { placed, rejected } = await f.place();
    expect(placed).toEqual([]);
    expect(rejected.some((r) => r.runnerId === "acme-1" && (r.until ?? 0) > f.now)).toBe(true);
  });

const signInCases = {
  /* Why: No account is connected, so each runner says that the agent isn't signed in. */
  "signed out": { asks: true, prepare: async () => {} },
  "a broken sign-in": {
    asks: true,
    prepare: async (f: Awaited<ReturnType<typeof acme>>) => {
      const account = await f.createAccount();
      for (const runnerId of ["acme-1", "acme-2"]) await f.bind(runnerId, account.id);
      await seed(f.db, (q) => q.orm.delete(q.t.agentAccountCredential));
    },
  },
  "a spent account beside a signed-out runner": {
    asks: false,
    prepare: async (f: Awaited<ReturnType<typeof acme>>) => {
      const binding = await f.bind("acme-1", (await f.createAccount()).id);
      await recordAccountObservation(f.db, {
        ...{ bindingId: binding.id, state: "exhausted", resetsAt: f.now + 60_000 },
        ...{ source: "result", sourceId: "spent", observedAt: f.now, now: f.now },
      });
    },
  },
  "a full account beside a signed-out runner": {
    asks: false,
    waits: true,
    prepare: async (f: Awaited<ReturnType<typeof acme>>) => {
      const account = await f.createAccount();
      const binding = await f.bind("acme-1", account.id);
      const use = { runnerId: "acme-1", accountId: account.id, bindingId: binding.id };
      await f.place();
      await seed(
        f.db,
        (q) => q.orm.update(q.t.agentAccount).set({ concurrency: 1 }),
        (q) =>
          q.orm.insert(q.t.runnerCommand).values({
            id: "cmd",
            runnerId: use.runnerId,
            kind: "run",
            envelope: {},
            expiresAt: f.now + 3_600_000,
          }),
      );
      await f.db.transaction((q) =>
        f.placement.startedSteps(q, {
          commandId: "cmd",
          runnerId: use.runnerId,
          itemId: f.item.id,
          profile: { agent: "claude", model: "opus" },
          account: { accountId: use.accountId, bindingId: use.bindingId, named: true },
          role: "implementer",
          purpose: "work",
          startedAt: f.now,
        }),
      );
      await seed(f.db, (q) =>
        q.orm.insert(q.t.runnerCommandAccount).values({
          ...{ ...use, commandId: "cmd", workspaceId: f.workspaceId, agent: "claude" },
          ...{ named: 1, recordedAt: f.now },
        }),
      );
    },
  },
  "runners that may belong to another member": {
    asks: false,
    purpose: "work",
    prepare: async () => {},
  },
} as const;

for (const [name, { asks, prepare, ...rest }] of Object.entries(signInCases))
  test(`${name} ${asks ? "asks at once" : "doesn't ask"}, whatever the error says`, async () => {
    const f = await acme();
    await prepare(f);
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const places = createAgentPlaces({
      store: f.db,
      now: () => f.now,
      placement: {
        ...f.placement,
        setupNeed: async () => ({ reason: "no-runner" }),
        canCreateIssueVm: async () => true,
      },
    });
    const error = await places
      .withRoom({
        itemId: f.item.id,
        profile: { agent: "claude" },
        role: "implementer",
        purpose: "prepare",
        ...("purpose" in rest ? { purpose: rest.purpose } : {}),
      })
      .then(
        () => null,
        (caught: Error) => caught,
      );
    warn.mockRestore();
    const question = () => unchangingErrorQuestion(f.db, error, "ENG-7");
    const asked = question();
    expect(error).toBeInstanceOf("waits" in rest ? RunnerCapacityWait : NoRunnerError);
    if (asks)
      expect(asked).toStartWith(
        "ENG-7 can't continue: no runner has a signed-in claude account (acme-1: agent ",
      );
    else expect(asked).toBeNull();
    error!.message = "Zzyzx";
    expect(question()).toBe(asked);
    const sameWords = new UserFacingError(
      new NoRunnerError("claude", [], ["acme-1: agent not signed in"]).message,
    );
    expect(unchangingErrorQuestion(f.db, sameWords, "ENG-7")).toBeNull();
  });
