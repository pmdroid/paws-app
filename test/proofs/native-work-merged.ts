import { widgetAgent } from "./fixtures/widget-agent";
import { JOB_KIND } from "../../src/core";
import {
  getWorkItemSteps,
  itemVisibleWith,
  listJobs,
  standaloneTeamId,
  workspaceSessionIdsSteps,
} from "../../src/db";
import { createPublicationGate } from "../../src/intake";
import { createAdmission, workspaceAdmitsStarts } from "../../src/scheduler";
import { saveAndStartWorkSteps } from "../../src/work-start";
import type { Proof } from "./harness";

const WORKSPACE = "01JZSTANDALONE00000000000W";
const ADMIN = "01JZSTANDALONE00000000000U";

/** Each publication check the orchestrator made, and its answer. */
const checks: { phase: "publish" | "merge"; ready: boolean }[] = [];

export default {
  covers: [
    "test/proofs/harness.ts",
    "src/work-start/**",
    "src/db/work-start.ts",
    "src/db/workspace.ts",
    "src/db/visible-items.ts",
    "src/db/workspace-scope.ts",
    "src/db/intake.ts",
    "src/db/readiness-inputs.ts",
    "src/db/item-dependencies.ts",
    "src/intake/readiness.ts",
    "test/fake-workspace.ts",
    "src/scheduler/admission.ts",
    "src/intake/publication.ts",
  ],
  summary:
    "An admin of a workspace with no Linear organization, as a GitHub sign-in makes it, starts work in Paws on a connected repository. The scheduler admits it as Paws does with GitHub sign-in and no Linear, and it is built, verified, pushed and merged past the publication check, shown to the workspace's members, with nothing posted to Linear.",
  agent: widgetAgent,
  // Admission and the publication check as Paws wires them with GitHub sign-in and no Linear.
  startupGates(db) {
    const admission = createAdmission({
      db,
      workspace: workspaceAdmitsStarts({ workspace: true, githubSignIn: true, linear: null }),
    });
    const gate = createPublicationGate({
      store: db,
      linear: () => null,
      canMerge: async (itemId) => (await admission.canMerge(itemId)).ok,
    });
    return {
      admission,
      publicationReady: async (itemId, phase, signal, candidate) => {
        const ready = await gate.publicationReady(itemId, phase, signal, candidate);
        checks.push({ phase, ready });
        return ready;
      },
    };
  },
  async run(proof) {
    checks.length = 0;
    // The workspace a GitHub sign-in claims: no Linear organization, one team, one admin.
    await proof.store.transaction(function* (q) {
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: WORKSPACE, linearOrganizationId: null, name: "Acme", createdAt: 1 }),
      );
      yield* q.exec(
        q.orm.insert(q.t.workspaceUser).values({
          id: ADMIN,
          linearUserId: null,
          githubId: 1,
          name: "Ada",
          email: "ada@example.test",
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: WORKSPACE,
          userId: ADMIN,
          role: "admin",
          source: "invite",
          active: 1,
          checkedAt: Date.now(),
        }),
      );
      yield* q.exec(
        q.orm
          .insert(q.t.workspaceUserTeam)
          .values({ workspaceId: WORKSPACE, userId: ADMIN, teamId: standaloneTeamId(WORKSPACE) }),
      );
      // The GitHub App's catalog lists the repository; the fixture's origin stands in for GitHub.
      yield* q.exec(
        q.orm.insert(q.t.repositoryCatalog).values({
          repository: "acme/widgets",
          owner: "acme",
          repo: "widgets",
          remoteUrl: proof.origin,
          defaultBranch: "main",
          refreshedAt: Date.now(),
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.workspaceRepository).values({
          workspaceId: WORKSPACE,
          teamId: standaloneTeamId(WORKSPACE),
          repository: "acme/widgets",
        }),
      );
    });
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-merged",
        title: "Sort widgets by colour",
        brief: "Sort the widget list by colour.",
        repository: "acme/widgets",
        mode: "code",
      }),
    );
    proof.expect("the work starts on the connected repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    // The scheduler's pass that places queued work, as Paws runs it after a start.
    await proof.dispatch();
    const state = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor(
      "the work started in Paws is merged",
      async () => ["merged", "failed", "manual", "cancelled"].includes((await state()) ?? ""),
      120_000,
    );
    const item = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
    proof.expect("the work started in Paws merged", item.state === "merged", {
      state: item.state,
    });
    proof.expect(
      "it has a Paws key and no Linear issue or session",
      item.linearIssueId === null && item.sessionKey === null,
      { key: item.key, linearIssueId: item.linearIssueId, sessionKey: item.sessionKey },
    );
    const visible = await proof.store.run((q) => workspaceSessionIdsSteps(q, WORKSPACE, ADMIN, ""));
    proof.expect(
      "the dashboard shows the work to a member of its workspace",
      itemVisibleWith(item, visible),
      { visible },
    );
    proof.expect(
      "the push, pull request write and merge passed the publication check",
      checks.some((check) => check.phase === "publish") &&
        checks.some((check) => check.phase === "merge") &&
        checks.every((check) => check.ready),
      { checks },
    );
    const mergeJobs = async () =>
      (await listJobs(proof.store)).filter((job) => job.queue === JOB_KIND.merge);
    await proof.waitFor(
      "the merge job finished",
      async () =>
        (await mergeJobs()).every((job) => job.status !== "pending" && job.status !== "running"),
      30_000,
    );
    const merges = await mergeJobs();
    proof.expect(
      "no merge job is left to retry",
      merges.every((job) => job.status !== "pending" && job.status !== "running"),
      { merges: merges.map((job) => ({ status: job.status, attempts: job.attempts })) },
    );
    await proof.flushLinear();
    proof.expect("nothing was posted to Linear", proof.linear.questions.length === 0, {
      questions: proof.linear.questions,
    });
  },
} satisfies Proof;
