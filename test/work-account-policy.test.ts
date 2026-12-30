import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, notInArray } from "drizzle-orm";
import {
  bindToOwnerRunnersSteps,
  followWorkspacePayerSteps,
  listAgentBindings,
  setWorkspacePayerSteps,
  standaloneTeamId,
  updateSettingSteps,
  viewerSetupFactsSteps,
  type Db,
  type Q,
} from "../src/db";
import { missingAgentAccountSteps } from "../src/loop/item-reads";
import { createRunnerPlacement, type PlacementRefusal } from "../src/runner-placement";
import { saveWork, startWork } from "../src/work-start";
import { inferenceModels } from "./inference-catalogue";
import { tempStore } from "./pglite";
import {
  bindFixtureAccounts,
  reportFixtureBindings,
  seed,
  seedCredential,
} from "./pglite-fixtures";

const NOW = Date.now();
const TEAM = standaloneTeamId("acme");
const AGENTS = ["claude", "codex", "opencode"] as const;
const ROLES = ["implementer", "reviewer"] as const;
const PEOPLE = ["requester", "colleague", "removed"] as const;

type Row = {
  name: string;
  owner: (typeof PEOPLE)[number];
  isolation: "issue_vm" | "none";
  requesterSignedIn?: false;
  result: { payer: string } | { refused: string };
  setup: "no-runner" | "no-agent-account" | null;
};

const TABLE: Row[] = [
  {
    name: "the requester's VM",
    owner: "requester",
    isolation: "issue_vm",
    result: { payer: "requester" },
    setup: null,
  },
  {
    name: "the requester's personal runner",
    owner: "requester",
    isolation: "none",
    result: { refused: "personal" },
    setup: "no-runner",
  },
  {
    name: "another member's personal runner",
    owner: "colleague",
    isolation: "none",
    result: { refused: "not-yours" },
    setup: "no-runner",
  },
  {
    name: "another member's VM, which that member's account pays for",
    owner: "colleague",
    isolation: "issue_vm",
    result: { payer: "colleague" },
    setup: null,
  },
  {
    name: "another member's VM when the requester has no account",
    owner: "colleague",
    isolation: "issue_vm",
    requesterSignedIn: false,
    result: { payer: "colleague" },
    setup: "no-agent-account",
  },
  {
    name: "a removed member's VM",
    owner: "removed",
    isolation: "issue_vm",
    result: { refused: "owner-inactive" },
    setup: "no-runner",
  },
];

let db: Db;
let close: () => Promise<void>;
let itemId: string;

beforeAll(async () => {
  ({ db, close } = await tempStore());
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "acme", linearOrganizationId: null, name: "Acme", createdAt: NOW }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        PEOPLE.map((id, index) => ({
          id,
          linearUserId: null,
          githubId: index + 1,
          name: id,
          email: `${id}@example.invalid`,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        PEOPLE.map((userId) => ({
          workspaceId: "acme",
          userId,
          role: "member",
          source: "invite",
          active: userId === "removed" ? 0 : 1,
          checkedAt: NOW,
        })),
      ),
    (q) =>
      q.orm
        .insert(q.t.workspaceUserTeam)
        .values(PEOPLE.map((userId) => ({ workspaceId: "acme", userId, teamId: TEAM }))),
    (q) =>
      q.orm.insert(q.t.runner).values(
        PEOPLE.map((ownerUserId) => ({
          id: `${ownerUserId}-runner`,
          workspaceId: "acme",
          ownerUserId,
          name: ownerUserId,
          status: "active",
          isolation: "none",
          createdAt: NOW,
          lastSeenAt: NOW,
        })),
      ),
    (q) =>
      q.orm
        .insert(q.t.runnerAgentPolicy)
        .values(
          PEOPLE.flatMap((owner) =>
            AGENTS.map((agent) => ({ runnerId: `${owner}-runner`, agent })),
          ),
        ),
  );
  await bindFixtureAccounts(db);
  await seed(db, inferenceModels("north", { model: "large" }));
  const actor = { workspaceId: "acme", userId: "requester" };
  const saved = await saveWork(db, {
    actor,
    idempotencyKey: "work",
    title: "Sort widgets",
    brief: "Add a sort.",
    repository: null,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  const started = await startWork(db, { actor, itemId: saved.item.id });
  if (!started.ok) throw new Error(started.refusal.message);
  itemId = started.item.id;
});
afterAll(() => close());

for (const row of TABLE)
  for (const agent of AGENTS)
    for (const role of ROLES)
      test(`${agent} ${role} work on ${row.name}`, async () => {
        const runnerId = `${row.owner}-runner`;
        await seed(
          db,
          (q) => q.orm.update(q.t.runner).set({ status: "revoked", revokedAt: NOW }),
          (q) =>
            q.orm
              .update(q.t.runner)
              .set({ status: "active", revokedAt: null, isolation: row.isolation })
              .where(eq(q.t.runner.id, runnerId)),
          (q) =>
            q.orm
              .update(q.t.agentAccount)
              .set({ enabled: row.requesterSignedIn === false ? 0 : 1 })
              .where(eq(q.t.agentAccount.ownerUserId, "requester")),
        );
        const placement = createRunnerPlacement({ store: db, now: () => NOW });
        const refusals: PlacementRefusal[] = [];
        const request = { itemId, profile: { agent }, role, purpose: "work" as const };
        const offered = await placement.candidates({
          ...request,
          onRejected: (refusal) => refusals.push(refusal),
        });
        const account = offered[0]?.account;
        const payer =
          account &&
          (
            await db.run((q) =>
              q.one(
                q.orm
                  .select({ id: q.t.agentAccount.ownerUserId })
                  .from(q.t.agentAccount)
                  .where(eq(q.t.agentAccount.id, account.accountId)),
              ),
            )
          )?.id;
        const refused = refusals.find((refusal) => refusal.runnerId === runnerId);
        expect(
          payer ? { payer } : { refused: refused?.eligibilityReason ?? refused?.detail },
        ).toEqual(row.result);
        expect(offered.map(({ id }) => id)).toEqual("payer" in row.result ? [runnerId] : []);
        expect((await placement.setupNeed!(request))?.reason ?? null).toBe(row.setup);

        const signedIn = row.requesterSignedIn !== false;
        const profile = { agent, model: null };
        const missing = await db.run((q) =>
          missingAgentAccountSteps(q, itemId, { implementer: profile, reviewer: profile }),
        );
        expect(missing).toEqual(signedIn ? null : { reason: "no-agent-account", agent });
        const facts = await db.run((q) => viewerSetupFactsSteps(q, "acme", "requester", false));
        expect(facts.agent).toBe(signedIn);
      });

const TYPES = ["subscription", "api_key"] as const;

async function requireTypes(requirements: Record<string, string>) {
  await db.transaction((q) =>
    updateSettingSteps(q, "required-accounts:acme", () => JSON.stringify(requirements)),
  );
}

/* Why: paws.yaml names the provider whose key pays, so a key counts only for such an entry. */
const KEYS = {
  claude: { agent: "claude", provider: "anthropic" },
  codex: { agent: "codex", provider: "openai" },
  opencode: { agent: "opencode", provider: "north", model: "large" },
} as const;

async function placed(agent: (typeof AGENTS)[number], key = false) {
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const use = key ? KEYS[agent] : { agent };
  const request = { itemId, profile: use, role: "implementer", purpose: "work" } as const;
  const profile = { model: null, ...use };
  return {
    offered: (await placement.candidates(request)).length > 0,
    need: await placement.setupNeed!(request),
    missing: await db.run((q) =>
      missingAgentAccountSteps(q, itemId, { implementer: profile, reviewer: profile }),
    ),
  };
}

const usable = { offered: true, need: null, missing: null };

async function onlyRequesterVm(auth: (typeof TYPES)[number] | null) {
  await seed(
    db,
    (q) => q.orm.update(q.t.runner).set({ status: "revoked", revokedAt: NOW }),
    (q) =>
      q.orm
        .update(q.t.runner)
        .set({ status: "active", revokedAt: null, isolation: "issue_vm" })
        .where(eq(q.t.runner.id, "requester-runner")),
    (q) => q.orm.update(q.t.agentAccount).set({ enabled: 1, auth }),
    ...AGENTS.map(
      (agent) => (q: Q) =>
        q.orm
          .update(q.t.agentAccount)
          .set({ signInMethod: auth === "api_key" ? KEYS[agent].provider : null })
          .where(eq(q.t.agentAccount.agent, agent)),
    ),
  );
}

for (const agent of AGENTS)
  for (const required of [...TYPES, "either"] as const)
    for (const auth of [...TYPES, null])
      test(`${agent} work with ${auth ?? "an unrecorded sign-in"} when ${required} is required`, async () => {
        await onlyRequesterVm(auth);
        await requireTypes({ [agent]: required });
        const key = auth === "api_key";
        if (required === "either" || auth === null || auth === required)
          return expect(await placed(agent, key)).toEqual(usable);
        const { provider } = KEYS[agent];
        const need = { reason: "no-agent-account" as const, agent, type: required };
        const named = key ? { ...need, provider } : need;
        expect(await placed(agent, key)).toEqual({ offered: false, need: named, missing: named });
      });

async function missingFor(signedIn: readonly string[]) {
  await onlyRequesterVm("subscription");
  await requireTypes({});
  await seed(db, (q) =>
    q.orm
      .update(q.t.agentAccount)
      .set({ enabled: 0 })
      .where(notInArray(q.t.agentAccount.agent, [...signedIn, "none"])),
  );
  return db.run((q) =>
    missingAgentAccountSteps(q, itemId, {
      implementer: { agent: "claude", model: null },
      reviewer: { agent: "codex", model: null },
    }),
  );
}

test("work needs its implementer and its reviewer signed in", async () => {
  expect(await missingFor(["codex"])).toEqual({ reason: "no-agent-account", agent: "claude" });
  expect(await missingFor(["claude"])).toEqual({
    reason: "no-agent-account",
    agent: "codex",
    forReviews: true,
  });
  expect(await missingFor(["claude", "codex"])).toBeNull();
});

test("a reviewer using the same agent with a different provider needs its own sign-in", async () => {
  await onlyRequesterVm("api_key");
  await requireTypes({});
  const need = await db.run((q) =>
    missingAgentAccountSteps(q, itemId, {
      implementer: KEYS.opencode,
      reviewer: { ...KEYS.opencode, provider: "south" },
    }),
  );
  expect(need).toEqual({
    reason: "no-agent-account",
    agent: "opencode",
    provider: "south",
    forReviews: true,
  });
});

test("a rule for one agent leaves the others alone", async () => {
  await onlyRequesterVm("subscription");
  await requireTypes({ claude: "api_key" });
  expect(await placed("codex")).toEqual(usable);
});

test("work that already ran a turn keeps its account when the rule gets stricter", async () => {
  await onlyRequesterVm("subscription");
  await requireTypes({ claude: "api_key" });
  expect((await placed("claude")).offered).toBe(false);
  const binding = (await listAgentBindings(db, "acme")).find(
    (row) => row.runnerId === "requester-runner" && row.agent === "claude",
  )!;
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.run).values({
        id: "ran",
        itemId,
        kind: "implement",
        agent: "claude",
        status: "ended",
        createdAt: NOW,
        updatedAt: NOW,
      }),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: "ran",
        runnerId: "requester-runner",
        workspaceId: "acme",
        generation: 1,
        runnerFence: 0,
        commandId: "turn",
        leaseUntil: NOW,
        endedAt: NOW,
      }),
    (q) =>
      q.orm.insert(q.t.runnerCommandAccount).values({
        commandId: "turn",
        workspaceId: "acme",
        runnerId: "requester-runner",
        agent: "claude",
        accountId: binding.accountId,
        bindingId: binding.id,
        named: 1,
        recordedAt: NOW,
      }),
  );
  expect(await placed("claude")).toEqual(usable);
});

async function workspacePays() {
  await onlyRequesterVm("subscription");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.issueVm).values({
        id: "vm",
        workspaceId: "acme",
        itemId,
        memberUserId: "requester",
        provider: "host",
        runnerId: "requester-runner",
        state: "awake",
        want: "awake",
        stateAt: NOW,
        createdAt: NOW,
      }),
    (q) =>
      q.orm.update(q.t.workItem).set({ paidBy: "workspace" }).where(eq(q.t.workItem.id, itemId)),
  );
}

const payerOf = async (agent: (typeof AGENTS)[number], key = true) => {
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const profile = key ? KEYS[agent] : { agent };
  const request = { itemId, profile, role: "reviewer", purpose: "work" } as const;
  return (await placement.candidates(request))[0]?.account?.accountId;
};

test("the workspace key pays for every agent, and personal work stays personal", async () => {
  await workspacePays();
  const need = { reason: "no-agent-account" as const, ...KEYS.claude, workspace: true };
  expect(await placed("claude", true)).toEqual({ offered: false, need, missing: need });

  const keys = new Map<string, string>();
  for (const agent of AGENTS) {
    const id = `key-${agent}`;
    keys.set(agent, id);
    await seed(db, (q) =>
      q.orm.insert(q.t.agentAccount).values({
        id,
        workspaceId: "acme",
        ownerUserId: null,
        agent,
        auth: "api_key",
        signInMethod: KEYS[agent].provider,
        label: "Workspace API key",
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
    await seedCredential(db, id, agent, NOW);
    await db.transaction((q) => bindToOwnerRunnersSteps(q, id, NOW));
  }
  await reportFixtureBindings(db, "acme", "requester-runner", NOW);
  const bound = (await listAgentBindings(db, "acme")).filter((row) => keys.has(row.agent));
  expect(
    bound.filter((row) => row.accountId.startsWith("key-")).map((row) => row.runnerId),
  ).toEqual(AGENTS.map(() => "requester-runner"));

  await seed(db, (q) =>
    q.orm
      .update(q.t.agentAccount)
      .set({ enabled: 0 })
      .where(eq(q.t.agentAccount.ownerUserId, "requester")),
  );
  for (const agent of AGENTS) {
    expect(await placed(agent, true)).toEqual(usable);
    expect(await payerOf(agent)).toBe(`key-${agent}`);
  }

  await seed(
    db,
    (q) => q.orm.update(q.t.agentAccount).set({ enabled: 1 }),
    (q) =>
      q.orm
        .update(q.t.agentAccount)
        .set({ enabled: 0 })
        .where(eq(q.t.agentAccount.id, "key-claude")),
  );
  expect(await placed("claude", true)).toEqual({ offered: false, need, missing: need });

  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ paidBy: "member" }).where(eq(q.t.workItem.id, itemId)),
  );
  await db.transaction((q) =>
    setWorkspacePayerSteps(q, {
      workspaceId: "acme",
      userId: "requester",
      payer: "workspace",
      now: NOW,
    }),
  );
  expect(await placed("codex")).toEqual(usable);
  expect(await payerOf("codex", false)).not.toBe("key-codex");

  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ paidBy: null }).where(eq(q.t.workItem.id, itemId)),
  );
  expect(await payerOf("codex")).toBe("key-codex");
  await seed(db, (q) =>
    q.orm
      .update(q.t.agentAccount)
      .set({ enabled: 0 })
      .where(eq(q.t.agentAccount.ownerUserId, "requester")),
  );
  const facts = await db.run((q) => viewerSetupFactsSteps(q, "acme", "requester", false));
  expect(facts.agent).toBe(true);
});

const setPayer = (payer: "member" | "workspace") =>
  db.transaction((q) =>
    setWorkspacePayerSteps(q, { workspaceId: "acme", userId: "requester", payer, now: NOW }),
  );

const follow = () => db.transaction((q) => followWorkspacePayerSteps(q, itemId, NOW));

async function vmAccounts() {
  const bound = (await listAgentBindings(db, "acme")).filter(
    (row) => row.runnerId === "requester-runner" && row.removedAt === null,
  );
  return new Set(bound.map((row) => (row.accountId.startsWith("key-") ? "workspace" : "member")));
}

async function startedOnWorkspaceKey() {
  await seed(
    db,
    (q) => q.orm.delete(q.t.runnerCommandAccount),
    (q) => q.orm.update(q.t.agentAccount).set({ enabled: 1 }),
    (q) => q.orm.update(q.t.workItem).set({ paidBy: "member" }).where(eq(q.t.workItem.id, itemId)),
  );
  await setPayer("workspace");
  await follow();
  expect(await vmAccounts()).toEqual(new Set(["workspace"]));
}

async function ranOn(owner: "member" | "workspace") {
  const binding = (await listAgentBindings(db, "acme")).find(
    (row) =>
      row.runnerId === "requester-runner" &&
      row.agent === "claude" &&
      row.accountId.startsWith("key-") === (owner === "workspace"),
  )!;
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerCommandAccount).values({
      commandId: "turn",
      workspaceId: "acme",
      runnerId: "requester-runner",
      agent: "claude",
      accountId: binding.accountId,
      bindingId: binding.id,
      named: 1,
      recordedAt: NOW,
    }),
  );
}

test("work that leaves the workspace's key gets the member's accounts on its VM, and only those", async () => {
  await startedOnWorkspaceKey();
  await ranOn("workspace");
  expect(await follow()).toBe(false);

  await setPayer("member");
  expect(await follow()).toBe(true);
  expect(await vmAccounts()).toEqual(new Set(["member"]));
  expect(await follow()).toBe(false);
  await reportFixtureBindings(db, "acme", "requester-runner", NOW);
  expect(await payerOf("codex", false)).not.toBe("key-codex");
  expect(await placed("codex")).toEqual(usable);
});

test("work that left the workspace's key follows the rule on sign-in types", async () => {
  await startedOnWorkspaceKey();
  await ranOn("workspace");
  await setPayer("member");
  await follow();
  await requireTypes({ claude: "api_key" });
  expect((await placed("claude")).missing).toEqual({
    reason: "no-agent-account",
    agent: "claude",
    type: "api_key",
  });
  await requireTypes({});
});

test("switching back returns the work to the workspace unless a member's account already ran it", async () => {
  await startedOnWorkspaceKey();
  await setPayer("member");
  await follow();
  await setPayer("workspace");
  expect(await follow()).toBe(true);
  expect(await vmAccounts()).toEqual(new Set(["workspace"]));

  await setPayer("member");
  await follow();
  await ranOn("member");
  await setPayer("workspace");
  expect(await follow()).toBe(false);
  expect(await vmAccounts()).toEqual(new Set(["member"]));
});
