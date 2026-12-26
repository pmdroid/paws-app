import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  openPawsStore,
  putWorkspaceUser,
  recordLinearInstallation,
  type Db,
} from "../src/db";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import type { RunnerCommand, RunnerResult } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { copyMigratedPglite } from "./pglite";
import { answeredCandidate } from "./published-candidate";
import { repositoryBinding } from "./repository-binding";

const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };

export async function runnerWorkFixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-result-recovery-"));
  const path = join(root, "pglite");
  const clock = { at: Date.now() };
  const now = () => clock.at;
  await copyMigratedPglite(path);
  let store = await openPawsStore({ url: null, pgliteDir: path });
  let db = store.store;
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now())),
    now: now(),
  });
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository: "fixture/repository", teamId: "team" }),
  );
  const issuer = join(root, "issuer");
  const control = createRunnerControl({
    store: db,
    authority: await initializeRunnerAuthority(issuer),
    disconnect() {},
    now,
  });
  const pending = {
    name: "Runner",
    csr: (await createRunnerKey(join(root, "client"))).csr,
  };
  const { runnerId } = await control.enroll({
    ...pending,
    token: (
      await control.createEnrollment(
        { workspaceId: workspace.id, userId, role: "admin", authenticatedAt: now(), teamIds: [] },
        pending,
      )
    ).token,
  });
  await seed(db, (q) =>
    q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
  );
  const item = await insertQueuedItem(db, { id: "item", now: now(), sessionKey: "session" });
  const { run } = await beginImplementRun(db, item.id, now());
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "app",
    appUserId: "app-user",
    sessionId: "session",
    teamId: "team",
    observedAtMs: now(),
  });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
  await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
  const keys = generateKeyPairSync("ed25519");
  const open = () => {
    const work = createRunnerWork({
      store: db,
      keyId: "fixture",
      privateKey: keys.privateKey,
      eventKey: Buffer.alloc(32, 7),
      now,
    });
    return { work, results: createRunnerResults({ store: db, work, now }) };
  };
  let services = open();
  function runCommand(generation: number): Extract<RunnerCommand, { type: "run" }> {
    return {
      type: "run",
      id: workspaceId(),
      runnerId,
      workspaceId: workspace.id,
      issuedAt: now(),
      expiresAt: now() + 300_000,
      runId: run.id,
      itemId: item.id,
      generation,
      repository,
      profile: { agent: "codex", model: "scripted" },
      prompt: "Fixture",
    };
  }
  async function admit(generation: number) {
    const command = runCommand(generation);
    await services.work.assign(command);
    const token = (
      await services.work.issueGrant({
        runnerId,
        runId: run.id,
        commandId: command.id,
        generation,
      })
    ).token;
    const result: RunnerResult = {
      executionId: workspaceId(),
      commandId: command.id,
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      candidateSha: "b".repeat(40),
    };
    const submit = () =>
      services.results.submit({ runnerId, runId: run.id, generation, token, result });
    // Why: A result may name a commit only once Paws has published it.
    const submitPublished = async () => {
      await answeredCandidate(db, { runId: run.id, generation }, result.candidateSha!);
      return submit();
    };
    return { command, result, submit: submitPublished, submitUnpublished: submit };
  }
  return {
    clock,
    runnerId,
    run,
    item,
    workspaceId: workspace.id,
    runCommand,
    admit,
    get db(): Db {
      return db;
    },
    get work() {
      return services.work;
    },
    get results() {
      return services.results;
    },
    async reopen() {
      await store.close();
      store = await openPawsStore({ url: null, pgliteDir: path });
      db = store.store;
      services = open();
    },
    async close() {
      await store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
