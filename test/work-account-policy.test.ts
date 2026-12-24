import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { standaloneTeamId, viewerSetupFactsSteps, type Db } from "../src/db";
import { missingAgentAccountSteps } from "../src/loop/item-reads";
import { createOnboardingReadiness } from "../src/onboarding-readiness";
import { createRunnerPlacement, type PlacementRefusal } from "../src/runner-placement";
import { saveWork, startWork } from "../src/work-start";
import { tempStore } from "./pglite";
import { bindFixtureAccounts, seed } from "./pglite-fixtures";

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
  const actor = { workspaceId: "acme", userId: "requester" };
  const saved = await saveWork(db, {
    actor,
    idempotencyKey: "work",
    title: "Sort widgets",
    brief: "Add a sort.",
    repository: null,
    mode: "code",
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
        const viewer = { workspaceId: "acme", userId: "requester", teamId: TEAM, now: NOW };
        const { agents } = await createOnboardingReadiness(db)(viewer);
        if (agent !== "opencode") expect(agents[agent] === "connected").toBe(signedIn);
      });
