import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  confirmIssueVmStartupSteps,
  createAgentAccountSteps,
  createRunnerEnrollmentSteps,
  enrollRunnerSteps,
  listAgentBindingsSteps,
  noteRunnerSeenSteps,
  recordRunnerAccountCapabilitySteps,
  recordRunnerHostStatusSteps,
  recordRunnerRepositoriesSteps,
  setAgentAccountEnabledSteps,
  signOutAgentAccountSteps,
  type Db,
} from "../src/db";
import { issueVmPlacementSteps, markIssueVmAwakeSteps, recordIssueVmSteps } from "../src/issue-vm";
import {
  bindingReadinessSteps,
  createRunnerPlacement,
  type PlacementRefusal,
} from "../src/runner-placement";
import {
  MINIMUM_RUNNER_VERSION,
  RUNNER_ACCOUNT_PROTOCOL,
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
} from "../src/runner-protocol";
import { workspaceId, workspaceTokenHash } from "../src/workspace";
import { offerFixtureModels, sealedCredentialSecret, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function seedAccount(
  db: Db,
  workspaceIdValue: string,
  ownerUserId: string,
  agent: "claude" | "codex" | "grok",
  signedIn: boolean,
) {
  const created = await db.transaction((q) =>
    createAgentAccountSteps(q, {
      workspaceId: workspaceIdValue,
      ownerUserId,
      agent,
      label: `${agent}-${ownerUserId}`,
      now: NOW,
    }),
  );
  if (signedIn)
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.agentAccountCredential).values({
          accountId: created.id,
          agent,
          ciphertext: "",
          version: 1,
          updatedAt: NOW,
          runnerId: null,
        }),
      sealedCredentialSecret(created.id, NOW),
    );
  return created.id;
}

test("issue VM enrollment activates the runner, sets issue_vm isolation, binds signed-in accounts and gates placement until online", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const { queue, workspace, userId } = await workspaceWithRunners(db);
  await queue("PAS-1");

  const claude = await seedAccount(db, workspace.id, userId, "claude", true);
  const codexDisabled = await seedAccount(db, workspace.id, userId, "codex", true);
  await db.transaction((q) =>
    setAgentAccountEnabledSteps(q, {
      workspaceId: workspace.id,
      accountId: codexDisabled,
      enabled: false,
      now: NOW,
    }),
  );
  const grokSignedOut = await seedAccount(db, workspace.id, userId, "grok", true);
  await db.transaction((q) =>
    signOutAgentAccountSteps(q, {
      workspaceId: workspace.id,
      accountId: grokSignedOut,
      now: NOW + 1,
    }),
  );

  const vmId = await db.transaction((q) =>
    recordIssueVmSteps(q, {
      workspaceId: workspace.id,
      itemId: "PAS-1",
      memberUserId: userId,
      provider: "exe-dev",
      now: NOW,
    }),
  );
  const token = "issue-vm-enrollment-token";
  await db.transaction((q) =>
    createRunnerEnrollmentSteps(q, {
      id: workspaceId(NOW),
      tokenHash: workspaceTokenHash(token),
      workspaceId: workspace.id,
      userId,
      name: `paws-vm-${vmId.toLowerCase()}`,
      expiresAt: NOW + 600_000,
      now: NOW,
      issueVmId: vmId,
    }),
  );

  const runnerId = workspaceId(NOW + 1);
  await db.transaction((q) =>
    enrollRunnerSteps(q, {
      tokenHash: workspaceTokenHash(token),
      runnerId,
      name: `paws-vm-${vmId.toLowerCase()}`,
      certificate: {
        fingerprint: "issue-vm-fp",
        serial: "1",
        pem: "pem",
        notBefore: NOW,
        notAfter: NOW + 86_400_000,
      },
      now: NOW + 1,
    }),
  );

  const [runnerRow] = await db.run((q) =>
    q.all(q.orm.select().from(q.t.runner).where(eq(q.t.runner.id, runnerId))),
  );
  expect(runnerRow).toMatchObject({
    id: runnerId,
    status: "active",
    isolation: "issue_vm",
  });

  const bindings = await db.run((q) => listAgentBindingsSteps(q, workspace.id));
  expect(bindings.map((row) => [row.accountId, row.runnerId])).toEqual([[claude, runnerId]]);

  await db.transaction((q) => markIssueVmAwakeSteps(q, { id: vmId, now: NOW + 2 }));

  // Before the VM runner sends its first heartbeat, issueVmPlacementSteps waits instead of dispatching.
  const waitingOffline = await db.transaction((q) =>
    issueVmPlacementSteps(q, {
      workspaceId: workspace.id,
      memberUserId: userId,
      itemId: "PAS-1",
      providers: ["exe-dev"],
      now: NOW + 3,
    }),
  );
  expect(waitingOffline).toEqual({ wait: "Waiting for its issue VM runner to come online" });

  const liveBindings = [{ bindingId: bindings[0]!.id, agent: "claude" as const }];
  await db.transaction(function* (q) {
    yield* noteRunnerSeenSteps(q, runnerId, NOW + 4);
    yield* recordRunnerHostStatusSteps(
      q,
      runnerId,
      { runnerVersion: MINIMUM_RUNNER_VERSION.join(".") },
      NOW + 4,
    );
    yield* recordRunnerRepositoriesSteps(q, runnerId, [REPOSITORY], NOW + 4);
    yield* recordRunnerAccountCapabilitySteps(
      q,
      runnerId,
      { protocol: RUNNER_ACCOUNT_PROTOCOL, bindings: liveBindings },
      NOW + 4,
    );
  });
  await offerFixtureModels(db, runnerId, "claude", ["opus"], NOW + 4);

  const ready = await db.transaction((q) =>
    issueVmPlacementSteps(q, {
      workspaceId: workspace.id,
      memberUserId: userId,
      itemId: "PAS-1",
      providers: ["exe-dev"],
      now: NOW + 5,
    }),
  );
  expect(ready).toEqual({ runnerId });

  const placement = createRunnerPlacement({ store: db, now: () => NOW + 5 });
  // Because isolation = 'issue_vm' is now set, protocol < RUNNER_MEMORY_ACCOUNT_PROTOCOL is rejected.
  expect(
    await db.run((q) =>
      bindingReadinessSteps(q, { bindingId: bindings[0]!.id, now: NOW + 5, runnerCapacity: false }),
    ),
  ).toEqual({ ready: false, reason: "sign-ins-on-disk", until: null });
  const refusals: PlacementRefusal[] = [];
  expect(
    await placement.candidates({
      itemId: "PAS-1",
      profile: { agent: "claude", model: "opus" },
      role: "implementer",
      purpose: "work",
      onRejected: (refusal) => refusals.push(refusal),
    }),
  ).toEqual([]);
  expect(refusals.find((refusal) => refusal.runnerId === runnerId)).toEqual({
    runnerId,
    code: "other",
    detail: "the issue VM keeps sign-ins on disk; its account homes are not on a tmpfs",
    eligibilityReason: "sign-ins-on-disk",
  });

  // With memory-only account protocol reported, placement selects the issue VM runner with Claude bound.
  await db.transaction((q) =>
    recordRunnerAccountCapabilitySteps(
      q,
      runnerId,
      { protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL, bindings: liveBindings },
      NOW + 6,
    ),
  );
  const candidates = await placement.candidates({
    itemId: "PAS-1",
    profile: { agent: "claude", model: "opus" },
    role: "implementer",
    purpose: "work",
  });
  expect(candidates).toEqual([
    {
      id: runnerId,
      workspaceId: workspace.id,
      account: { accountId: claude, bindingId: bindings[0]!.id, named: true },
    },
  ]);
});

test("first-boot enrollment is one-use, deadline-bound and fenced on firewall-confirmed VM identity", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const { queue, workspace, userId } = await workspaceWithRunners(db);
  await queue("PAS-1");
  const vmId = await db.transaction((q) =>
    recordIssueVmSteps(q, {
      workspaceId: workspace.id,
      itemId: "PAS-1",
      memberUserId: userId,
      provider: "exe-dev",
      now: NOW,
    }),
  );
  const move = (fields: { generation?: number; deadlineAt?: number }) =>
    seed(db, (q) =>
      q.orm
        .update(q.t.issueVm)
        .set({ operation: "create", ...fields })
        .where(eq(q.t.issueVm.id, vmId)),
    );
  await move({ generation: 1, deadlineAt: NOW + 90_000 });

  const tokenHash = workspaceTokenHash("synthetic-first-boot-token");
  const name = `paws-${vmId.toLowerCase()}`;
  const issue = () => workspaceId(NOW);
  let issuanceId = issue();
  const mint = (generation: number, expiresAt = NOW + 60_000) =>
    db.transaction((q) =>
      createRunnerEnrollmentSteps(q, {
        id: issuanceId,
        tokenHash,
        workspaceId: workspace.id,
        userId,
        name,
        expiresAt,
        now: NOW,
        issueVmId: vmId,
        issueVmGeneration: generation,
      }),
    );
  const enroll = (runnerName = name) =>
    db.transaction((q) =>
      enrollRunnerSteps(q, {
        tokenHash,
        runnerId: workspaceId(NOW + 1),
        name: runnerName,
        certificate: {
          fingerprint: "first-boot-fp",
          serial: "42",
          pem: "fixture",
          notBefore: NOW,
          notAfter: NOW + 86_400_000,
        },
        now: NOW + 1,
      }),
    );
  await expect(mint(2)).rejects.toThrow("current create operation");
  await expect(mint(1, NOW + 90_001)).rejects.toThrow("current create operation");
  await mint(1);
  await expect(enroll()).rejects.toThrow("no longer valid for this VM create operation");
  await move({ generation: 2 });
  await expect(enroll()).rejects.toThrow("no longer valid for this VM create operation");
  issuanceId = issue();
  await mint(2);
  const confirm = (receipt: string, providerVmId = "fixture-firewall-verified-id", now = NOW + 1) =>
    db.transaction((q) =>
      confirmIssueVmStartupSteps(q, {
        issueVmId: vmId,
        generation: 2,
        issuanceId: receipt,
        providerVmId,
        now,
      }),
    );
  await expect(confirm("another-issuance")).resolves.toBe(false);
  await expect(confirm(issuanceId, "fixture-firewall-verified-id", NOW + 60_000)).resolves.toBe(
    false,
  );
  await expect(confirm(issuanceId)).resolves.toBe(true);
  await expect(confirm(issuanceId, "different-server")).resolves.toBe(false);
  await expect(mint(2)).rejects.toThrow("current create operation");
  await expect(enroll("wrong-name")).rejects.toThrow(
    "no longer valid for this VM create operation",
  );
  await expect(enroll()).resolves.toMatchObject({ issueVmId: vmId, issueVmGeneration: 2 });
  await expect(enroll()).rejects.toThrow("invalid or expired");
});
