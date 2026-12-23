import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createAccountManagement } from "../../src/account-management";
import { FakeClock, JOB_KIND } from "../../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  bindAgentAccount,
  cancelPendingItemJobsSteps,
  createAgentAccount,
  createRunnerEnrollmentSteps,
  enrollRunnerSteps,
  removeAgentBinding,
  listAgentBindingsSteps,
  noteRunnerSeenSteps,
  putWorkspaceUser,
  recordRunnerRepositoriesSteps,
  syncWorkspaceMember,
  setItemOwnerSteps,
  enqueueJob,
  ensureLinearSession,
  getRunnerSetupHold,
  getWorkItem,
  getWorkItemRepository,
  listWorkItems,
  recordLinearInstallation,
  listItemHolds,
  listJobs,
  latestItemIssueVmSteps,
  listWorkItemEventRows,
  markIssueVmTokenMintedSteps,
  moveIssueVmSteps,
  runnerHasCapacity,
  setIssueVmProviderIdSteps,
  saveSchedulerAdmission,
  setAgentAccountEnabled,
} from "../../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPhaseSteps,
  issueVmPlacementSteps,
  type IssueVmDrivers,
} from "../../src/issue-vm";
import { createLiveStatusProvider, parseIssueDetailResponse } from "../../src/dashboard";
import { createInboxStore, createLinearIntake } from "../../src/linear";
import { attachOrchestrator, reportIssueVmPhaseSteps } from "../../src/loop";
import { createRemoteAgentRunner, createRemoteSessionAgentRunner } from "../../src/runner-backend";
import { createRunnerHelpers } from "../../src/runner-helpers";
import { createRunnerHealth } from "../../src/runner-health";
import { createRunnerModels } from "../../src/runner-models";
import { RunnerCommandSchema } from "../../src/runner-protocol";
import {
  createRunnerPlacement,
  itemOwnerHasEligibleRunnerSteps,
  ownRunnerFreeSteps,
  itemOwnerScopeSteps,
} from "../../src/runner-placement";
import { createRunnerResults } from "../../src/runner-results";
import { createRunnerWork } from "../../src/runner-work";
import { findOpenQuestion } from "../../src/questions";
import { repoLayout } from "../e2e-harness";
import { workspaceAdmission } from "../fake-workspace";
import { currentRunnerHost, reportFixtureBindings, seed, seedCredential } from "../pglite-fixtures";
import { seedSettings } from "../saved-settings";
import { advanceRunnerFixtureInstance, runnerFixtureInstance } from "../runner-instance-fixture";
import { seedCommand, seedRun, seedWork } from "../runner-rows";
import { NOW, workspaceWithRunners } from "../runner-slot-fixture";
import { workspaceId } from "../../src/workspace";
import { waitFor } from "../wait-for";
import { ACME, type Proof } from "./harness";

export default {
  covers: [
    "src/db/agent-accounts.ts",
    "src/runner-placement/*.ts",
    "src/loop/orchestrator.ts",
    "src/loop/issue-vm-progress.ts",
    "src/issue-vm/*.ts",
    "src/runner-backend/index.ts",
    "src/db/runner-capacity.ts",
    "src/dashboard/src/live/provider.ts",
  ],
  summary:
    "A repository-bound item requests an issue VM and reports its phases in Linear and the status API.",
  agent: () => [],
  async run(proof) {
    const store = proof.store;
    const repository = "acme/widgets";
    const { queue, pair, userId, workspace } = await workspaceWithRunners(store, repository);
    const layout = await repoLayout("bound-issue-vm-");
    const clock = new FakeClock(NOW);
    const now = () => clock.now();
    const work = createRunnerWork({
      store,
      keyId: "fixture",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32, 7),
      now,
    });
    const results = createRunnerResults({ store, work, now });
    const health = createRunnerHealth({ store, work, now });
    const placement = createRunnerPlacement({ store, now });
    const runnerProbes: string[] = [];
    health.read = async (runnerId) => {
      runnerProbes.push(runnerId);
      throw new Error("Fixture stopped after runner selection");
    };
    let providerEnabled = true;
    let enableOnPlacementFailure = false;
    const instanceId = await runnerFixtureInstance(store, now());
    let dispatchOnAssignment = false;
    const remote = createRemoteAgentRunner({
      store,
      work,
      results,
      health,
      now,
      placement: {
        ...placement,
        setupNeed: undefined,
        async candidates(request) {
          const candidates = await placement.candidates(request);
          if (enableOnPlacementFailure && candidates.length === 0) providerEnabled = true;
          return candidates;
        },
      },
      instanceId,
      fetchCandidate: async () => {
        throw new Error("No candidate expected");
      },
    });
    const helpers = createRunnerHelpers({
      store,
      now,
      keyId: "fixture",
      privateKey: generateKeyPairSync("ed25519").privateKey,
    });
    const sessions = createRemoteSessionAgentRunner({
      store,
      now,
      placement: { ...placement, setupNeed: undefined },
      helpers,
    });
    const jobs = new JobLoop(store, clock);
    const otherJobs = new JobLoop(store, clock);
    const outbox = new OutboxDispatcher(store, clock);
    const driver = createFakeIssueVmDriver();
    let observeCreate: ((id: string) => Promise<void>) | undefined;
    const issueVmDrivers = {
      "exe-dev": {
        ...driver,
        async create(id, call) {
          await observeCreate?.(id);
          await driver.create(id, call);
        },
      },
    } satisfies IssueVmDrivers;
    const journal: string[] = [];
    const sweep = createIssueVmSweep(store, {
      drivers: issueVmDrivers,
      now,
      onPhase: reportIssueVmPhaseSteps,
    });
    const provider = createLiveStatusProvider(store, { now: () => new Date(now()), env: {} });
    const vmStatus = async (id: string) => {
      const result = parseIssueDetailResponse(await provider.issue(id));
      if (!result.ok) throw new Error(result.error);
      return result.response.issueVm;
    };
    const thoughts = (id: string) =>
      proof.linear.progress
        .filter(
          ({ sessionId, kind, body }) =>
            sessionId === `session-${id}` &&
            kind === "thought" &&
            /issue VM|Paws runner on/.test(body),
        )
        .map(({ body }) => body);
    const attach = (jobLoop: JobLoop) =>
      attachOrchestrator({
        store,
        clock,
        jobs: jobLoop,
        outbox,
        pawsRoot: layout.pawsRoot,
        home: layout.home,
        admission: workspaceAdmission(store),
        tracker: proof.linear,
        journal: (line) => journal.push(line),
        linearTaskModes: true,
        intakePlacement: placement,
        readRepositoryConfig: async () => ({ vm: { packages: [] } }),
        repositories: [{ owner: "acme", repo: "widgets", remoteUrl: layout.bare }],
        remoteExecution: {
          get dispatchOnAssignment() {
            return dispatchOnAssignment;
          },
          agentForItem: remote.forItem,
          agentForSession: sessions.forSession,
        },
        ownerHasRunner: (q, itemId, agent, at) =>
          itemOwnerHasEligibleRunnerSteps(q, { itemId, agent, now: at }),
        ownRunnerFree: (q, itemId, profile, at) =>
          ownRunnerFreeSteps(q, store, { itemId, ...profile, now: at }),
        eligibleRunner: async () => null,
        issueVmProvidersAvailable: () => providerEnabled,
        issueVm: function* (q, itemId, at, options) {
          const scope = yield* itemOwnerScopeSteps(q, itemId);
          if (!scope) throw new Error("No item owner");
          return yield* issueVmPlacementSteps(q, {
            workspaceId: scope.workspaceId,
            memberUserId: scope.ownerUserId,
            itemId,
            now: at,
            create: options?.create,
            providers: providerEnabled
              ? (Object.keys(issueVmDrivers) as (keyof IssueVmDrivers)[])
              : [],
            repository: { name: repository, read: () => ({ packages: [] }) },
          });
        },
      });
    const orchestrator = attach(jobs);
    const otherOrchestrator = attach(otherJobs);
    const inbox = createInboxStore(store);
    const intake = createLinearIntake({
      store: inbox,
      tracker: proof.linear,
      now,
      signal: new AbortController().signal,
      followUp: (event) => orchestrator.onLinearEvent(event),
    });
    const delegate = async (sessionId: string, creatorId: string, issueId: string) => {
      await recordLinearInstallation(store, {
        organizationId: "org",
        oauthClientId: "app",
        appUserId: "app-user",
        sessionId,
        teamId: "team",
        observedAtMs: now(),
      });
      await inbox.commit({
        dedupeKey: `session:${sessionId}:created`,
        deliveryId: null,
        source: "webhook",
        action: "created",
        sessionId,
        issueId,
        activityId: null,
        body: null,
        signal: null,
        updatedAtMs: now(),
        payload: JSON.stringify({ organizationId: "org", agentSession: { creatorId } }),
      });
      intake.queue.wake();
      await intake.queue.idle();
    };
    const bind = async (itemId: string) => {
      await queue(itemId);
      await seed(store, (q) =>
        q.orm
          .update(q.t.workItemRepository)
          .set({ remoteUrl: layout.bare })
          .where(eq(q.t.workItemRepository.itemId, itemId)),
      );
    };
    const classifyOnStart = async (itemId: string, issueVmIntake: boolean) => {
      await ensureLinearSession(store, {
        sessionId: `session-${itemId}`,
        issueId: ACME.issueId,
        creatorId: "owner",
        now: now(),
      });
      await seed(
        store,
        (q) => q.orm.delete(q.t.workItemTask).where(eq(q.t.workItemTask.itemId, itemId)),
        (q) =>
          q.orm
            .update(q.t.workItem)
            .set({
              taskKey: itemId,
              linearIssueId: ACME.issueId,
              ...(issueVmIntake
                ? {
                    brief: {
                      issue: {
                        title: "Count widgets per shelf",
                        source: "linear",
                        issueId: ACME.issueId,
                        identifier: ACME.identifier,
                        description: "Write the shelf count to widgets.txt.",
                        acceptanceCriteria: null,
                      },
                      epic: null,
                      issueVmIntake: true,
                    },
                  }
                : {}),
            })
            .where(eq(q.t.workItem.id, itemId)),
      );
    };
    const start = async (
      itemId: string,
      runnerId?: string,
      classify = false,
      ownerUserId = userId,
    ) => {
      await bind(itemId);
      if (ownerUserId !== userId) await store.run((q) => setItemOwnerSteps(q, itemId, ownerUserId));
      if (classify) await classifyOnStart(itemId, runnerId === undefined);
      const jobId = await enqueueJob(store, {
        queue: JOB_KIND.start,
        payload: { itemId },
        now: now(),
      });
      await saveSchedulerAdmission(store, {
        itemId,
        jobId,
        repositoryKey: repository,
        sessionId: `session-${itemId}`,
        now: now(),
        ...(runnerId ? { runnerId } : {}),
      });
    };
    const recover = async (itemId: string) => {
      await applyWorkItemEvent(store, itemId, "dispatched");
      await applyWorkItemEvent(store, itemId, "lease_expired");
      await enqueueJob(store, { queue: JOB_KIND.resume, payload: { itemId }, now: now() });
    };
    const vms = (itemId: string) =>
      store.run((q) =>
        q.all(q.orm.select().from(q.t.issueVm).where(eq(q.t.issueVm.itemId, itemId))),
      );
    const wait = async (itemId: string) =>
      (await getWorkItem(store, itemId))?.state === "queued" &&
      (await listJobs(store)).some(({ status, payload }) => {
        const { itemId: id, handoff } = payload as { itemId: string; handoff?: string };
        return (
          id === itemId && status === "pending" && handoff === "Wait for the repository's issue VM."
        );
      });
    try {
      const account = (agent: "claude" | "codex", ownerUserId = userId) =>
        createAgentAccount(store, {
          workspaceId: workspace.id,
          ownerUserId,
          agent,
          label: ownerUserId === userId ? agent : `member-${agent}`,
          now: now(),
        });
      await bind("missing-implementer");
      await recover("missing-implementer");
      await jobs.tick([JOB_KIND.resume]);
      const implementerHold = await getRunnerSetupHold(store, "missing-implementer");
      proof.expect(
        "A bound resume with neither account holds for the implementer without requesting a VM",
        implementerHold?.reason === "no-agent-account" &&
          implementerHold.agent === "claude" &&
          (await vms("missing-implementer")).length === 0,
        implementerHold,
      );
      await applyWorkItemEvent(store, "missing-implementer", "cancel");
      await store.transaction((q) =>
        cancelPendingItemJobsSteps(q, JOB_KIND.resume, "missing-implementer", now()),
      );
      const implementer = await account("claude");
      await seedCredential(store, implementer.id, "claude", now());
      await bind("missing-reviewer");
      await orchestrator.reconcileExecution();
      await orchestrator.reconcileExecution();
      await outbox.tick();
      await outbox.idle();
      const reviewerHold = await getRunnerSetupHold(store, "missing-reviewer");
      const reviewLines = () =>
        proof.linear.progress.filter(({ body }) =>
          body.includes("signed in a Codex account for reviews"),
        );
      proof.expect(
        "Scheduler admission holds for the reviewer, creates no VM and posts one Linear thought",
        reviewerHold?.reason === "no-agent-account" &&
          reviewerHold.agent === "codex" &&
          (await vms("missing-reviewer")).length === 0 &&
          reviewLines().length === 1,
        { reviewerHold, lines: reviewLines() },
      );
      await jobs.tick([JOB_KIND.runnerSetupCheck]);
      const reviewer = await account("codex");
      const api = createAccountManagement({
        store,
        secretsDir: join(layout.pawsRoot, "secrets"),
        now,
        checkApiKey: async () => true,
      });
      const signIn = async (id: string, owner: string, role: "admin" | "member") => {
        const principal = {
          workspaceId: workspace.id,
          userId: owner,
          role,
          authenticatedAt: now(),
          teamIds: [],
        };
        const response = await api(
          new Request(`http://127.0.0.1/api/runners/agent-accounts/${id}/api-key`, {
            method: "PUT",
            body: JSON.stringify({ key: "fake-api-key" }),
          }),
          principal,
        );
        if (!response?.ok) throw new Error(`Saving fake sign-in failed (${response?.status})`);
      };
      await signIn(reviewer.id, userId, "admin");
      await jobs.tick([JOB_KIND.runnerSetupCheck]);
      proof.expect(
        "The reviewer sign-in releases the hold and scheduler admission requests the VM",
        (await getRunnerSetupHold(store, "missing-reviewer")) === null &&
          (await vms("missing-reviewer")).length === 1 &&
          reviewLines().length === 1,
      );
      await applyWorkItemEvent(store, "missing-reviewer", "cancel");
      await seedSettings(store, "[issue_vm]\nper_member = 3\n");
      const member = await putWorkspaceUser(store, {
        id: workspaceId(now()),
        linearUserId: "member",
        name: "Member",
        email: "member@example.invalid",
      });
      await syncWorkspaceMember(store, {
        workspaceId: workspace.id,
        userId: member,
        role: "member",
        active: true,
        teamIds: ["team"],
        now: now(),
      });
      const memberAccounts = await Promise.all(
        (["claude", "codex"] as const).map(async (agent) => {
          const created = await account(agent, member);
          await seedCredential(store, created.id, agent, now());
          return created.id;
        }),
      );
      const epic = {
        ...proof.linear.epics.get(ACME.issueId)!,
        linearIssueId: "vm-intake",
        identifier: "ACME-30",
      };
      proof.linear.epics.set(epic.linearIssueId, {
        ...epic,
        subIssues: [
          { linearIssueId: "child", identifier: "ACME-9", title: "Child", description: null },
        ],
      });
      await seedSettings(store, "[issue_vm]\nper_member = 0\n");
      await delegate("vm-off", "member", epic.linearIssueId);
      proof.expect(
        "A member with VMs off gets one reply and no retry",
        (await inbox.listUnhandled()).length === 0 &&
          proof.linear.progress.filter(
            ({ sessionId, kind, body }) =>
              sessionId === "vm-off" &&
              kind === "response" &&
              body ===
                "You have no runner Paws can use, and issue VMs are off for you. Pair a runner or ask an admin to enable issue VMs.",
          ).length === 1,
      );
      await seedSettings(store, "[issue_vm]\nper_member = 3\n");
      await delegate("session-bound", "member", epic.linearIssueId);
      const boundItem = (await listWorkItems(store)).find(
        ({ sessionKey }) => sessionKey === "session-bound",
      );
      if (!boundItem) throw new Error("Intake did not create an item for the VM");
      const boundId = boundItem.id;
      const [bound] = await vms(boundId);
      proof.expect(
        "Intake creates the parent item and queues its VM before dispatching a helper",
        boundItem.linearIssueId === epic.linearIssueId &&
          boundItem.state === "queued" &&
          bound?.memberUserId === member &&
          (await store.run((q) => helpers.openSteps(q, "session-bound"))) === null &&
          (await listItemHolds(store)).some(
            ({ itemId, blockers }) =>
              itemId === boundId && blockers.includes("Waiting for its issue VM to be created"),
          ),
      );
      proof.linear.epics.set(epic.linearIssueId, epic);
      await bind("recovering");
      await recover("recovering");
      await jobs.tick([JOB_KIND.resume]);
      const events = (await listWorkItemEventRows(store, "recovering")).map((event) => event.event);
      proof.expect(
        "Lease expiry and recovery lead to a VM wait",
        (await vms("recovering")).length === 1 &&
          (await wait("recovering")) &&
          Bun.deepEquals(events, ["dispatched", "lease_expired", "recovered", "restart"]),
        events,
      );
      await seedSettings(store, "[issue_vm]\nper_member = 5\n");
      const revoked = await pair("deleted-runner", 1, [repository]);
      await seed(store, (q) =>
        q.orm
          .update(q.t.runner)
          .set({ status: "revoked", revokedAt: now() })
          .where(eq(q.t.runner.id, revoked)),
      );
      await start("fresh-classification", undefined, true);
      await Promise.all([jobs.tick([JOB_KIND.start]), otherJobs.tick([JOB_KIND.start])]);
      proof.expect(
        "Concurrent fresh starts blocked at classification request one VM for the owner and queue a wait",
        (await vms("fresh-classification")).length === 1 &&
          (await vms("fresh-classification"))[0]?.memberUserId === userId &&
          (await wait("fresh-classification")),
        journal.filter((line) => line.includes("item=fresh-classification ")),
      );
      await applyWorkItemEvent(store, "fresh-classification", "cancel");
      await store.transaction((q) =>
        cancelPendingItemJobsSteps(q, JOB_KIND.resume, "fresh-classification", now()),
      );
      providerEnabled = false;
      await start("disabled", undefined, true);
      await jobs.tick([JOB_KIND.start]);
      proof.expect(
        "Disabling providers preserves the no-runner error with no VM",
        (await vms("disabled")).length === 0 &&
          journal.some(
            (line) =>
              line.includes("item=disabled ") &&
              line.endsWith(
                "No paired runner can run claude for this issue right now. Check runner availability and usage limits, then retry.",
              ),
          ),
        journal.filter((line) => line.includes("item=disabled ")),
      );
      await applyWorkItemEvent(store, "disabled", "cancel");
      await seedSettings(store, "[issue_vm]\nper_member = 6\n");
      await bind("late-provider");
      await recover("late-provider");
      enableOnPlacementFailure = true;
      await jobs.tick([JOB_KIND.resume]);
      enableOnPlacementFailure = false;
      proof.expect(
        "A no-runner error during resume requeues when the provider becomes available",
        (await vms("late-provider")).length === 1 && (await wait("late-provider")),
      );
      providerEnabled = true;
      await start("admitted", "scheduler-runner", true);
      await jobs.tick([JOB_KIND.start]);
      proof.expect(
        "A scheduler runner assignment skips issue VM placement",
        (await vms("admitted")).length === 0 &&
          journal.some(
            (line) => line.includes("item=admitted ") && line.includes("No paired runner can run"),
          ),
      );
      await applyWorkItemEvent(store, "admitted", "cancel");
      await seedSettings(store, "[issue_vm]\nper_member = 1\n");
      await start("over-limit");
      await jobs.tick([JOB_KIND.start]);
      await orchestrator.reconcileExecution();
      const hold = (await listItemHolds(store)).find((item) => item.itemId === "over-limit");
      proof.expect(
        "An admission refusal preserves its wait line and creates no VM",
        (await vms("over-limit")).length === 0 &&
          (await wait("over-limit")) &&
          hold?.blockers.some((line) => line.startsWith("Waiting for an issue VM: its owner")) ===
            true,
        hold,
      );

      const waiting = await vmStatus("over-limit");
      proof.expect(
        "The status API exposes the admission wait before a VM exists",
        waiting?.phase === "waiting" &&
          waiting.detail === hold?.blockers[0] &&
          waiting.since === new Date(now()).toISOString(),
        waiting,
      );
      const vmRunner = workspaceId(now());
      const failedId = (await vms("recovering"))[0]!.id;
      await store.run((q) =>
        moveIssueVmSteps(q, {
          id: failedId,
          generation: 0,
          now: now(),
          set: { state: "failed", failure: "The runner install failed." },
        }),
      );
      const observeTwice = async () => {
        await orchestrator.reconcileExecution();
        await orchestrator.reconcileExecution();
      };
      observeCreate = async (id) => {
        if (id !== bound!.id) return;
        await store.run((q) =>
          setIssueVmProviderIdSteps(q, { id: bound!.id, providerVmId: "provider-vm", now: now() }),
        );
        await observeTwice();
        clock.advance(1);
        await store.run((q) => markIssueVmTokenMintedSteps(q, { id: bound!.id, now: now() }));
        await observeTwice();
        const installing = await vmStatus(boundItem.linearIdentifier!);
        proof.expect(
          "The status contract preserves the installing phase and its token timestamp",
          installing?.phase === "installing" &&
            installing.state === "creating" &&
            installing.since === new Date(now()).toISOString(),
          installing,
        );
        await store.transaction(function* (q) {
          const name = `paws-iv-${id.toLowerCase()}`;
          const enrollment = { tokenHash: "fake-vm-enrollment-hash", name, now: now() };
          yield* createRunnerEnrollmentSteps(q, {
            ...enrollment,
            id: workspaceId(now()),
            workspaceId: workspace.id,
            userId: bound!.memberUserId,
            expiresAt: now() + 60_000,
            issueVmId: id,
          });
          yield* enrollRunnerSteps(q, {
            ...enrollment,
            runnerId: vmRunner,
            certificate: {
              fingerprint: "fake-vm-fingerprint",
              serial: "1",
              pem: "pem",
              notBefore: now(),
              notAfter: now() + 60_000,
            },
          });
          yield* noteRunnerSeenSteps(q, vmRunner, now());
          yield* q.exec(currentRunnerHost(q, vmRunner, now()));
          yield* recordRunnerRepositoriesSteps(q, vmRunner, [repository], now());
        });
        await reportFixtureBindings(store, workspace.id, vmRunner, now());
        await observeTwice();
      };
      await sweep();
      await sweep();
      const firstPlacement = await placement.candidates({
        itemId: boundId,
        profile: { agent: "claude" },
        role: "implementer",
        purpose: "work",
      });
      const bindings = (await store.run((q) => listAgentBindingsSteps(q, workspace.id))).filter(
        (row) => row.runnerId === vmRunner,
      );
      proof.expect(
        "Enrollment binds only the member's centrally stored accounts and first placement uses their Claude account",
        Bun.deepEquals(bindings.map((row) => row.accountId).sort(), [...memberAccounts].sort()) &&
          firstPlacement[0]?.id === vmRunner &&
          firstPlacement[0].account?.accountId === memberAccounts[0],
        { bindings, firstPlacement },
      );
      await setAgentAccountEnabled(store, {
        workspaceId: workspace.id,
        accountId: memberAccounts[1]!,
        enabled: false,
        now: now(),
      });
      const personal = await pair("member-full", 3, [repository]);
      await seed(store, (q) =>
        q.orm.update(q.t.runner).set({ ownerUserId: member }).where(eq(q.t.runner.id, personal)),
      );
      const accountId = memberAccounts[0]!;
      const personalBinding = await bindAgentAccount(store, {
        workspaceId: workspace.id,
        userId: member,
        accountId,
        runnerId: personal,
        now: now(),
      });
      for (let index = 0; index < 3; index++) {
        const runId = `personal-run-${index}`;
        const commandId = `command-${runId}`;
        await queue(runId);
        await seedRun(store, runId, runId);
        await seedWork(store, runId, personal, { workspaceId: workspace.id });
        await seedCommand(store, commandId, { runnerId: personal, runId, kind: "run" });
        await seed(
          store,
          (q) =>
            q.orm.insert(q.t.runnerCommandAccount).values({
              workspaceId: workspace.id,
              commandId,
              runnerId: personal,
              accountId,
              bindingId: personalBinding.id,
              agent: "claude",
              named: 1,
              recordedAt: now(),
            }),
          (q) =>
            q.orm.insert(q.t.runnerExecutionUsage).values({
              commandId,
              runnerId: personal,
              ownerUserId: member,
              agent: "claude",
              role: "implementer",
              purpose: "work",
              startedAt: now(),
            }),
        );
      }
      const candidates = () =>
        placement.candidates({
          itemId: boundId,
          profile: { agent: "claude", model: "sonnet" },
          role: "implementer",
          purpose: "work",
        });
      proof.expect(
        "Queued work waits for a model probe on its idle VM",
        (await getWorkItem(store, boundId))?.state === "queued" &&
          !(await runnerHasCapacity(store, personal, now())) &&
          (await candidates()).length === 0,
      );
      const login = await health.request(
        {
          workspaceId: workspace.id,
          userId,
          role: "admin",
          teamIds: [],
          authenticatedAt: now(),
        },
        vmRunner,
        { type: "login_check", agent: "claude" },
      );
      const vmAccount = {
        accountId,
        bindingId: bindings.find((row) => row.agent === "claude")!.id,
      };
      const submit = (commandId: string, probe: boolean) =>
        health.submit(vmRunner, {
          commandId,
          account: vmAccount,
          executionId: "01J00000000000000000000000",
          role: "implementer",
          stopReason: "end_turn",
          authRequired: false,
          agentExited: true,
          cancelled: false,
          timedOut: false,
          ...(probe
            ? { models: [{ id: "sonnet", name: "Sonnet" }] }
            : { login: { agent: "claude", authenticated: true, method: "subscription" } }),
        });
      await submit(login.commandId, false);
      const models = createRunnerModels({ store, work, now });
      await models.refresh();
      const commands = (await work.commands(vmRunner)).map(({ payload }) =>
        RunnerCommandSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString())),
      );
      const probe = commands.find((command) => command.type === "probe");
      proof.expect(
        "The model probe uses the same account as the full member runner",
        probe?.account?.accountId === accountId,
        probe?.id,
      );
      if (!probe) return;
      await submit(probe.id, true);
      await models.refresh();
      const ready = await candidates();
      proof.expect(
        "After probing, the queued item can use the VM while the member runner stays full",
        ready[0]?.id === vmRunner &&
          ready[0].account?.accountId === accountId &&
          !(await runnerHasCapacity(store, personal, now())),
        ready,
      );
      await seed(store, (q) =>
        q.orm
          .update(q.t.runner)
          .set({ status: "revoked", revokedAt: now() })
          .where(eq(q.t.runner.id, personal)),
      );
      await outbox.idle();
      while ((await outbox.tick()).length) await outbox.idle();
      const refused = thoughts("over-limit");
      proof.expect(
        "Linear reports the admission wait once",
        Bun.deepEquals(refused, [waiting?.detail]),
        refused,
      );
      const emitted = thoughts("bound");
      proof.expect(
        "Five VM phases reach the Linear session in order, once each, without announcing a start before dispatch",
        Bun.deepEquals(emitted, [
          "Requested an issue VM on exe-dev.",
          "exe-dev is creating the issue VM.",
          "Installing the Paws runner on the issue VM.",
          "Waiting for the issue VM's runner to connect.",
          "The issue VM is online; waiting for the scheduler to start the agent.",
        ]),
        emitted,
      );
      const failures = thoughts("recovering").filter((line) =>
        line.startsWith("The issue VM failed"),
      );
      proof.expect(
        "Linear reports the stored failure once before replacement",
        Bun.deepEquals(failures, [
          "The issue VM failed: The runner install failed. Paws replaces it.",
        ]),
        failures,
      );
      const failed = await vmStatus("recovering");
      proof.expect(
        "The status API preserves the VM failure detail",
        failed?.phase === "failed" && failed.detail === "The runner install failed.",
        failed,
      );
      const shape = (await store.run((q) => latestItemIssueVmSteps(q, boundId)))!;
      const phases = await store.run(function* (q) {
        const derive = (change: Partial<typeof shape>, at = now()) =>
          issueVmPhaseSteps(q, { ...shape, ...change }, at);
        return [
          (yield* derive({
            state: "creating",
            runnerId: null,
            tokenMintedAt: null,
            providerVmId: null,
          }))?.phase,
          (yield* derive({ state: "creating", runnerId: null, tokenMintedAt: null }))?.phase,
          (yield* derive({ state: "creating", runnerId: null }))?.phase,
          (yield* derive({}, now() + 60_000))?.phase,
          (yield* derive({}))?.phase,
          (yield* derive({ operation: "wake", state: "asleep" }))?.phase,
          (yield* derive({ operation: "sleep" }))?.phase,
          (yield* derive({ state: "asleep" }))?.phase,
          (yield* derive({ state: "failed" }))?.phase,
          (yield* derive({ state: "deleting" }))?.phase,
          (yield* issueVmPhaseSteps(q, null, now(), {
            line: "Reading the repository VM requirements",
            since: now(),
          }))?.phase,
        ];
      });
      proof.expect(
        "The phase reader classifies each VM shape, including an offline runner",
        Bun.deepEquals(phases, [
          "requested",
          "creating",
          "installing",
          "connecting",
          "ready",
          "waking",
          "sleeping",
          "asleep",
          "failed",
          "removing",
          "waiting",
        ]),
        phases,
      );
      await store.transaction((q) =>
        cancelPendingItemJobsSteps(q, JOB_KIND.resume, boundId, now()),
      );
      await removeAgentBinding(store, {
        workspaceId: workspace.id,
        bindingId: bindings.find((row) => row.agent === "claude")!.id,
        now: now(),
      });
      dispatchOnAssignment = true;
      const jobId = await enqueueJob(store, {
        queue: JOB_KIND.resume,
        payload: { itemId: boundId },
        now: now(),
      });
      await saveSchedulerAdmission(store, {
        itemId: boundId,
        jobId,
        repositoryKey: repository,
        sessionId: "session-bound",
        now: now(),
      });
      await jobs.tick([JOB_KIND.resume]);
      const asked = await findOpenQuestion(store, "session-bound");
      proof.expect(
        "A missing Claude binding opens a Retry question on the first attempt",
        asked?.reason === "unchanging_error" &&
          asked.body.includes("Sign in a Claude account for Member") &&
          Bun.deepEquals(asked.options, ["Retry", "Stop"]) &&
          (await getWorkItem(store, boundId))?.state === "queued",
        asked,
      );
      if (!asked) return;
      clock.advance(300_001);
      while (await jobs.tick([JOB_KIND.resume])) await outbox.idle();
      proof.expect(
        "Waiting for sign-in keeps the same question open without a start timeout",
        (await findOpenQuestion(store, "session-bound"))?.id === asked.id &&
          !(await listWorkItemEventRows(store, boundId)).some(
            (event) => event.event === "start_timed_out",
          ),
      );
      await signIn(memberAccounts[0]!, member, "member");
      await advanceRunnerFixtureInstance(store, instanceId, now());
      await store.run((q) => noteRunnerSeenSteps(q, vmRunner, now()));
      await reportFixtureBindings(store, workspace.id, vmRunner, now());
      const answer = await orchestrator.answerFromPaws({
        questionId: asked.id,
        answer: "Retry",
        answeredBy: "member",
        answeredByName: "Member",
      });
      const resumed = jobs.tick([JOB_KIND.resume]);
      const helper = await waitFor(() => store.run((q) => helpers.openSteps(q, "session-bound")), {
        observe: () => journal.filter((line) => line.includes(`item=${boundId} `)),
      });
      if (helper)
        await helpers.submit(helper.runnerId, {
          executionId: "01J00000000000000000000000",
          commandId: helper.id,
          account: helper.account,
          role: "implementer",
          stopReason: "end_turn",
          cancelled: false,
          timedOut: false,
          authRequired: false,
          agentExited: true,
          text: '{"mode":"code"}',
        });
      await resumed;
      proof.expect(
        "Signing in and choosing Retry places on the same VM with the member’s Claude account",
        answer === "answered" &&
          helper?.account?.accountId === memberAccounts[0] &&
          (await vms(boundId)).length === 1 &&
          helper?.runnerId === vmRunner &&
          Bun.deepEquals(runnerProbes, [vmRunner]) &&
          (await getWorkItemRepository(store, boundId))?.repo === "widgets",
        { answer, classifierRunner: helper?.runnerId, account: helper?.account, runnerProbes },
      );
      await seed(store, (q) =>
        q.orm.update(q.t.runner).set({ isolation: "issue_vm" }).where(eq(q.t.runner.id, vmRunner)),
      );
      const { concurrency } = await work.heartbeat(vmRunner, 4, {}, 16);
      await seedRun(store, "fixture-live-turn", boundId);
      await seedWork(store, "fixture-live-turn", vmRunner, { workspaceId: workspace.id });
      const secondTurnFits = await runnerHasCapacity(store, vmRunner, now(), "fixture-second-turn");
      proof.expect(
        "An issue VM reporting four slots is told to apply one and cannot take a second turn",
        concurrency === 1 && !secondTurnFits,
        { concurrency, secondTurnFits },
      );
      const own = await pair("owner-runner", 2, [repository]);
      await store.run((q) => noteRunnerSeenSteps(q, own, now()));
      await reportFixtureBindings(store, workspace.id, own, now());
      proof.linear.epics.set("own-intake", {
        ...epic,
        linearIssueId: "own-intake",
        identifier: "ACME-31",
        subIssues: [
          { linearIssueId: "own-child", identifier: "ACME-32", title: "Child", description: null },
        ],
      });
      const receiving = delegate("own-intake", "owner", "own-intake");
      const early = await waitFor(() => store.run((q) => helpers.openSteps(q, "own-intake")));
      if (!early) throw new Error("No classification command");
      proof.expect(
        "A paired owner still classifies before intake creates an item",
        early.runnerId === own &&
          early.purpose === "classify" &&
          !(await listWorkItems(store)).some(({ sessionKey }) => sessionKey === "own-intake"),
      );
      await helpers.submit(own, {
        executionId: "01J00000000000000000000001",
        commandId: early.id,
        account: early.account,
        role: "implementer",
        stopReason: "end_turn",
        cancelled: false,
        timedOut: false,
        authRequired: false,
        agentExited: true,
        text: '{"mode":"plan"}',
      });
      await receiving;

      await seedSettings(store, "[issue_vm]\nper_member = 10\n");
      proof.linear.epics.set("late-runner", {
        ...epic,
        linearIssueId: "late-runner",
        identifier: "ACME-33",
        subIssues: [
          { linearIssueId: "late-child", identifier: "ACME-34", title: "Child", description: null },
        ],
      });
      await setAgentAccountEnabled(store, {
        workspaceId: workspace.id,
        accountId: memberAccounts[1]!,
        enabled: true,
        now: now(),
      });
      await delegate("late-runner", "member", "late-runner");
      proof.linear.epics.set("late-runner", {
        ...epic,
        linearIssueId: "late-runner",
        identifier: "ACME-33",
      });
      await orchestrator.reconcileExecution();
      while (await jobs.tick([JOB_KIND.start])) await outbox.idle();
      const lateItem = (await listWorkItems(store)).find(
        ({ sessionKey }) => sessionKey === "late-runner",
      );
      const [lateVm] = lateItem ? await vms(lateItem.id) : [];
      proof.expect(
        "With no runner of their own, the member's item waits for a VM that is still being created",
        lateItem?.brief?.issueVmIntake === true &&
          lateVm?.state === "creating" &&
          lateVm.want === "awake" &&
          (await listItemHolds(store)).some(
            ({ itemId, blockers }) =>
              itemId === lateItem.id && blockers.includes("Waiting for its issue VM to be created"),
          ),
        lateVm,
      );
      if (!lateItem || !lateVm) return;
      const memberRunner = await pair("member-late", 1, [repository]);
      await seed(store, (q) =>
        q.orm
          .update(q.t.runner)
          .set({ ownerUserId: member })
          .where(eq(q.t.runner.id, memberRunner)),
      );
      for (const memberAccount of memberAccounts)
        await bindAgentAccount(store, {
          workspaceId: workspace.id,
          userId: member,
          accountId: memberAccount,
          runnerId: memberRunner,
          now: now(),
        });
      await store.run((q) => noteRunnerSeenSteps(q, memberRunner, now()));
      await reportFixtureBindings(store, workspace.id, memberRunner, now());
      runnerProbes.length = 0;
      await orchestrator.reconcileExecution();
      const lateTurn = jobs.tick([JOB_KIND.start]);
      const lateHelper = await waitFor(
        () => store.run((q) => helpers.openSteps(q, "late-runner")),
        { observe: () => journal.filter((line) => line.includes(`item=${lateItem.id} `)) },
      );
      if (lateHelper)
        await helpers.submit(lateHelper.runnerId, {
          executionId: "01J00000000000000000000002",
          commandId: lateHelper.id,
          account: lateHelper.account,
          role: "implementer",
          stopReason: "end_turn",
          cancelled: false,
          timedOut: false,
          authRequired: false,
          agentExited: true,
          text: '{"mode":"code"}',
        });
      await lateTurn;
      const [released] = await vms(lateItem.id);
      proof.expect(
        "Once the member's runner is eligible, classification and the first turn go to it",
        lateHelper?.runnerId === memberRunner && Bun.deepEquals(runnerProbes, [memberRunner]),
        { helper: lateHelper?.runnerId, memberRunner, runnerProbes },
      );
      proof.expect(
        "The unused VM is told to sleep and no longer belongs to the item",
        released?.want === "asleep" &&
          released.releasedAt !== null &&
          (await store.run((q) => latestItemIssueVmSteps(q, lateItem.id))) === null,
        released,
      );
      const [boundVm] = await vms(boundId);
      proof.expect(
        "The item that already ran on its issue VM keeps it",
        boundVm?.releasedAt === null && boundVm.runnerId === vmRunner,
        boundVm,
      );
    } finally {
      await intake.queue.stop();
      await intake.onEvent.close();
      await Promise.all([orchestrator.shutdown(), otherOrchestrator.shutdown()]);
      await outbox.idle();
      await layout.cleanup();
    }
  },
} satisfies Proof;
