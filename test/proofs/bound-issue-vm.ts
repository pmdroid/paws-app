import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createAccountManagement } from "../../src/account-management";
import { FakeClock, JOB_KIND } from "../../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  cancelPendingItemJobsSteps,
  createAgentAccount,
  enqueueJob,
  ensureLinearSession,
  getRunnerSetupHold,
  getWorkItem,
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
  setIssueVmRunnerSteps,
} from "../../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPhaseSteps,
  issueVmPlacementSteps,
  type IssueVmDrivers,
} from "../../src/issue-vm";
import { createLiveStatusProvider, parseIssueDetailResponse } from "../../src/dashboard";
import { attachOrchestrator, reportIssueVmPhaseSteps } from "../../src/loop";
import { createRemoteAgentRunner, createRemoteSessionAgentRunner } from "../../src/runner-backend";
import { createRunnerHelpers } from "../../src/runner-helpers";
import { createRunnerHealth } from "../../src/runner-health";
import {
  createRunnerPlacement,
  itemOwnerHasEligibleRunnerSteps,
  itemOwnerScopeSteps,
} from "../../src/runner-placement";
import { createRunnerResults } from "../../src/runner-results";
import { createRunnerWork } from "../../src/runner-work";
import { repoLayout } from "../e2e-harness";
import { workspaceAdmission } from "../fake-workspace";
import { seed, seedCredential } from "../pglite-fixtures";
import { seedSettings } from "../saved-settings";
import { runnerFixtureInstance } from "../runner-instance-fixture";
import { seedRun, seedWork } from "../runner-rows";
import { NOW, workspaceWithRunners } from "../runner-slot-fixture";
import { waitFor } from "../wait-for";
import { ACME, type Proof } from "./harness";

export default {
  covers: [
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
      instanceId: await runnerFixtureInstance(store, now()),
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
    const sessions = createRemoteSessionAgentRunner({ store, now, placement, helpers });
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
        remoteExecution: {
          agentForItem: remote.forItem,
          agentForSession: sessions.forSession,
        },
        ownerHasRunner: (q, itemId, agent, at) =>
          itemOwnerHasEligibleRunnerSteps(q, { itemId, agent, now: at }),
        eligibleRunner: async () => null,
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
    const bind = async (itemId: string) => {
      await queue(itemId);
      await seed(store, (q) =>
        q.orm
          .update(q.t.workItemRepository)
          .set({ remoteUrl: layout.bare })
          .where(eq(q.t.workItemRepository.itemId, itemId)),
      );
    };
    const classifyOnStart = async (itemId: string) => {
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
            .set({ taskKey: itemId, linearIssueId: ACME.issueId })
            .where(eq(q.t.workItem.id, itemId)),
      );
    };
    const start = async (itemId: string, runnerId?: string, classify = false) => {
      await bind(itemId);
      if (classify) await classifyOnStart(itemId);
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
      const account = (agent: "claude" | "codex") =>
        createAgentAccount(store, {
          workspaceId: workspace.id,
          ownerUserId: userId,
          agent,
          label: agent,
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
      const response = await api(
        new Request(`http://127.0.0.1/api/runners/agent-accounts/${reviewer.id}/api-key`, {
          method: "PUT",
          body: JSON.stringify({ key: "fake-codex-key" }),
        }),
        { workspaceId: workspace.id, userId, role: "admin", authenticatedAt: now(), teamIds: [] },
      );
      if (!response?.ok) throw new Error(`Saving the fake credential failed (${response?.status})`);
      await jobs.tick([JOB_KIND.runnerSetupCheck]);
      proof.expect(
        "The reviewer sign-in releases the hold and scheduler admission requests the VM",
        (await getRunnerSetupHold(store, "missing-reviewer")) === null &&
          (await vms("missing-reviewer")).length === 1 &&
          reviewLines().length === 1,
      );
      await applyWorkItemEvent(store, "missing-reviewer", "cancel");
      await seedSettings(store, "[issue_vm]\nper_member = 3\n");
      await start("bound");
      await Promise.all([jobs.tick([JOB_KIND.start]), otherJobs.tick([JOB_KIND.start])]);
      const [bound] = await vms("bound");
      proof.expect(
        "Concurrent starts request one VM for the owner and queue the existing wait",
        (await vms("bound")).length === 1 &&
          bound?.memberUserId === userId &&
          (await wait("bound")),
      );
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
      const vmRunner = await pair("issue-vm-runner", 1, [repository]);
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
          setIssueVmProviderIdSteps(q, { id: bound!.id, providerVmId: "provider-vm" }),
        );
        await observeTwice();
        clock.advance(1);
        await store.run((q) => markIssueVmTokenMintedSteps(q, { id: bound!.id, now: now() }));
        await observeTwice();
        const installing = await vmStatus("bound");
        proof.expect(
          "The status contract preserves the installing phase and its token timestamp",
          installing?.phase === "installing" &&
            installing.state === "creating" &&
            installing.since === new Date(now()).toISOString(),
          installing,
        );
        await store.run((q) => setIssueVmRunnerSteps(q, { id: bound!.id, runnerId: vmRunner }));
        await observeTwice();
      };
      await sweep();
      await sweep();
      const [awake] = await vms("bound");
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
        "Five VM phases reach the Linear session in order, once each",
        Bun.deepEquals(emitted, [
          "Requested an issue VM on exe-dev.",
          "exe-dev is creating the issue VM.",
          "Installing the Paws runner on the issue VM.",
          "Waiting for the issue VM's runner to connect.",
          "The issue VM is ready; starting the agent.",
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
      const shape = (await store.run((q) => latestItemIssueVmSteps(q, "bound")))!;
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
      await setAgentAccountEnabled(store, {
        workspaceId: workspace.id,
        accountId: reviewer.id,
        enabled: false,
        now: now(),
      });
      await store.transaction((q) =>
        cancelPendingItemJobsSteps(q, JOB_KIND.resume, "bound", now()),
      );
      await classifyOnStart("bound");
      await recover("bound");
      const resumed = jobs.tick([JOB_KIND.resume]);
      const helper = await waitFor(() => store.run((q) => helpers.openSteps(q, "session-bound")), {
        observe: () => journal.filter((line) => line.includes("item=bound ")),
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
        "An awake issue VM is reused even when the reviewer account is disabled",
        awake?.state === "awake" &&
          (await vms("bound")).length === 1 &&
          helper?.runnerId === vmRunner &&
          Bun.deepEquals(runnerProbes, [vmRunner]),
        { awake, classifierRunner: helper?.runnerId, calls: driver.calls, runnerProbes },
      );
      await seed(store, (q) =>
        q.orm.update(q.t.runner).set({ isolation: "issue_vm" }).where(eq(q.t.runner.id, vmRunner)),
      );
      const { concurrency } = await work.heartbeat(vmRunner, 4, {}, 16);
      await seedRun(store, "fixture-live-turn", "bound");
      await seedWork(store, "fixture-live-turn", vmRunner, { workspaceId: workspace.id });
      const secondTurnFits = await runnerHasCapacity(store, vmRunner, now(), "fixture-second-turn");
      proof.expect(
        "An issue VM reporting four slots is told to apply one and cannot take a second turn",
        concurrency === 1 && !secondTurnFits,
        { concurrency, secondTurnFits },
      );
    } finally {
      await Promise.all([orchestrator.shutdown(), otherOrchestrator.shutdown()]);
      await outbox.idle();
      await layout.cleanup();
    }
  },
} satisfies Proof;
