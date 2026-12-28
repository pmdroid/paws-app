import { ownAgents } from "../plugin-sources";
import { eq } from "drizzle-orm";
import { join } from "node:path";
import { createAccountManagement } from "../../src/account-management";
import * as data from "../../src/db";
import * as placement from "../../src/runner-placement";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { widgetAgent } from "./fixtures/widget-agent";
import { ACME, type Proof } from "./harness";

const origin = "https://paws.example";
const line = `You haven't signed in a Codex account with a subscription in Paws yet. Add one in Settings › Agent accounts: ${origin}/dashboard/settings/agent-accounts. I'll start as soon as it's signed in.`;
let runnerId = "";
export default {
  covers: [
    "src/{db/agent-accounts.ts,runner-placement/eligible.ts,loop/orchestrator.ts,scheduler/scheduler.ts,account-management/**}",
  ],
  summary: "Work for Codex starts after its owner saves a credential.",
  agents: {
    implementer: { agent: "codex", model: null },
    reviewer: { agent: "codex", model: "gpt-5.4" },
  },
  publicUrl: origin,
  agent: widgetAgent,
  ownerHasRunner: (q, itemId, use, now) =>
    placement.itemOwnerHasEligibleRunnerSteps(q, { itemId, ...use, now }),
  runnerSetup: (db) => ({
    runnerSetupNeed: (itemId, use, now) =>
      db.run((q) => placement.itemOwnerRunnerSetupNeedSteps(q, { itemId, ...use, now })),
    itemRunners: (_q, _itemId, { agent }) =>
      data.syncSteps(() => ({
        repository: "acme/widgets",
        agent,
        runners: runnerId ? [{ id: runnerId, name: "a", rejection: null, hostConfig: null }] : [],
      })),
    eligibleRunner: async () => null,
    issueVm: (_q, _itemId, _now, options) =>
      data.syncSteps(() => (options?.create === false ? { prepare: true } : null)),
  }),
  async run(proof) {
    const db = proof.store;
    const pawsRoot = process.env.PAWS_HOME!;
    const { workspace, userId, pair } = await workspaceWithRunners(db, ACME.repository);
    runnerId = await pair("a", 1, null);
    const principal = {
      workspaceId: workspace.id,
      userId,
      role: "admin" as const,
      authenticatedAt: Date.now(),
      teamIds: [],
    };
    const account = await data.createAgentAccount(db, {
      workspaceId: workspace.id,
      ownerUserId: userId,
      agent: "codex",
      label: "Codex",
      now: principal.authenticatedAt,
    });
    await proof.start(ACME, { actor: { workspaceId: workspace.id, userId } });
    const [item] = await data.listWorkItems(db);
    if (!item) throw new Error("The start did not create an item");
    const hold = () => data.getRunnerSetupHold(db, item.id);
    await proof.waitFor("the Codex setup hold", async () => (await hold()) !== null, 2_000);
    await proof.flushPosts();
    const stored = await hold();
    proof.expect(
      "the item is held before its implementer starts",
      stored?.reason === "no-agent-account" &&
        stored.agent === "codex" &&
        proof.launches.length === 0,
      stored,
    );
    const thoughts = async () => (await proof.posts()).filter(({ body }) => body === line);
    const key = `runner-setup:${item.id}:no-agent-account:codex:${stored?.since}`;
    const notified = await db.run((q) =>
      q.all(
        q.orm
          .select()
          .from(q.t.sessionActivity)
          .where(eq(q.t.sessionActivity.sourceKey, `outbox:${key}`)),
      ),
    );
    proof.expect(
      "The session gets one Codex sign-in thought with the dashboard link",
      (await thoughts()).length === 1 && notified.length === 1,
      { thoughts: await thoughts(), notified: notified.length },
    );
    if (!stored) return;
    const pendingCheck = async () =>
      (await data.listJobs(db)).find(
        (job) => job.queue === "runner_setup.check" && job.status === "pending",
      );
    await proof.waitFor("the initial setup check to finish", async () => !(await pendingCheck()));
    const api = createAccountManagement({
      store: db,
      secretsDir: join(pawsRoot, "secrets"),
      providers: ownAgents(undefined, undefined, async () => new Response()),
    });
    const response = await api(
      new Request(`http://127.0.0.1/api/runners/agent-accounts/${account.id}/api-key`, {
        method: "PUT",
        body: JSON.stringify({ key: "fake-codex-key" }),
      }),
      principal,
    );
    if (!response?.ok) throw new Error(`Saving the fake credential failed (${response?.status})`);
    const codexStarted = () =>
      proof.launches.some(
        ({ purpose, profile }) => purpose === "implement" && profile?.agent === "codex",
      );
    const started = await proof.waitFor("the Codex implementer to start", codexStarted, 15_000);
    await proof.flushPosts();
    proof.expect(
      "the hold ends and Codex starts without repeating the thought",
      started && (await hold()) === null && (await thoughts()).length === 1,
      await hold(),
    );
  },
} satisfies Proof;
