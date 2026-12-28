import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  insertIssueVmSteps,
  issueVmItemAgentsSteps,
  REVIEWER_MODEL_REASON,
  setIssueVmRunnerSteps,
} from "../src/db";
import { createRunnerHealth } from "../src/runner-health";
import { RunnerWorkFencedError } from "../src/runner-protocol";
import { createRunnerWork } from "../src/runner-work";
import { workspaceId } from "../src/workspace";
import { tempStore } from "./pglite";
import { bindFixtureAccounts, seed, signInFixtureRunner } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function fixture(isolation: "none" | "issue_vm" = "issue_vm") {
  const { db, close } = await tempStore();
  closers.push(close);
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const runnerId = await pair("vm", 1, null, isolation);
  for (const agent of ["codex", "opencode"]) await signInFixtureRunner(db, runnerId, agent);
  await bindFixtureAccounts(db, runnerId);
  await queue("one");
  const work = createRunnerWork({ store: db, now: () => NOW, eventKey: Buffer.alloc(32) });
  const health = createRunnerHealth({ store: db, work, now: () => NOW });
  if (isolation === "issue_vm")
    await db.transaction(function* (q) {
      const id = yield* insertIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId: "one",
        provider: "host",
        spec: {
          vcpus: 4,
          memoryGb: 8,
          diskGb: null,
          packages: [],
          probeAgent: "claude",
          probeProfiles: [
            { agent: "claude", model: null },
            { agent: "codex", model: null },
          ],
        },
        now: NOW,
      });
      yield* setIssueVmRunnerSteps(q, { id, runnerId });
    });
  return {
    db,
    runnerId,
    work,
    health,
    agents: async () => [...((await db.run((q) => issueVmItemAgentsSteps(q, runnerId))) ?? [])],
    admin: { workspaceId: workspace.id, userId, role: "admin", teamIds: [], authenticatedAt: NOW },
    checked: async () =>
      (
        await db.run((q) =>
          q.all(
            q.orm
              .select({ agent: q.t.runnerCommandAccount.agent })
              .from(q.t.runnerCommandAccount)
              .where(eq(q.t.runnerCommandAccount.runnerId, runnerId)),
          ),
        )
      )
        .map(({ agent }) => agent)
        .toSorted(),
    async starts(reviewer: string) {
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.run).values({
            id: "run",
            itemId: "one",
            kind: "implement",
            agent: "claude",
            status: "active",
            createdAt: NOW,
            updatedAt: NOW,
          }),
        (q) =>
          q.orm.insert(q.t.runProfile).values({
            runId: "run",
            snapshot: {
              profiles: {
                implementer: { agent: "claude", model: null },
                reviewer: { agent: reviewer, model: null },
              },
            },
            updatedAt: NOW,
          }),
        (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ currentRunId: "run", state: "verifying" })
            .where(eq(q.t.workItem.id, "one")),
      );
    },
  } as const;
}

test("a new issue VM checks only its item's agents, before the item has a run", async () => {
  const f = await fixture();
  await f.health.refresh();
  expect(await f.checked()).toEqual(["claude", "codex"]);
  expect(await f.health.afterSignIn(f.runnerId, "opencode")).toBe(false);
});

test("a runner that isn't an issue VM checks every signed-in agent", async () => {
  const f = await fixture("none");
  await f.health.refresh();
  expect(await f.checked()).toEqual(["claude", "codex", "opencode"]);
});

test("a reviewer that changes later gets its check on the VM of a verifying item", async () => {
  const f = await fixture();
  await f.starts("opencode");
  await f.health.refresh();
  expect(await f.checked()).toEqual(["claude", "codex", "opencode"]);
});

test("a reviewer that a person picks in an answer counts as the item's", async () => {
  const f = await fixture();
  await f.starts("codex");
  expect(await f.agents()).toEqual(["claude", "codex"]);
  await seed(f.db, (q) =>
    q.orm.insert(q.t.question).values({
      id: "question",
      itemId: "one",
      sessionId: "session-one",
      body: "Which model should review?",
      options: ["opencode some/model", "Stop"],
      status: "answered",
      answer: "opencode some/model",
      reason: REVIEWER_MODEL_REASON,
      createdAt: NOW,
      answeredAt: NOW,
    }),
  );
  expect(await f.agents()).toEqual(["claude", "codex", "opencode"]);
});

test("Paws refuses a check or a probe of another agent on an issue VM", async () => {
  const f = await fixture();
  const account = { accountId: "account", bindingId: "binding" };
  const command = {
    id: workspaceId(),
    runnerId: f.runnerId,
    workspaceId: f.admin.workspaceId,
    issuedAt: NOW,
    expiresAt: NOW + 60_000,
    account,
  };
  await expect(
    f.work.enqueue({ ...command, type: "login_check", agent: "opencode" }),
  ).rejects.toThrow(RunnerWorkFencedError);
  await expect(
    f.work.enqueue({ ...command, type: "probe", profile: { agent: "opencode", model: null } }),
  ).rejects.toThrow(RunnerWorkFencedError);
  const asked = await f.health.browser(
    new Request(`https://paws/api/runners/${f.runnerId}/health`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "login_check", agent: "opencode" }),
    }),
    { ...f.admin, teamIds: [] },
  );
  expect(asked?.status).toBe(409);
  expect(await asked!.json()).toEqual({
    error: "The issue of vm doesn't use opencode, so its sign-in isn't sent to that VM.",
  });
  expect(await f.checked()).toEqual([]);
});
