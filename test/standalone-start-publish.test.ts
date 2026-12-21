import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { standaloneTeamId, type Db } from "../src/db";
import { createPublicationGate } from "../src/intake";
import { createAdmission, workspaceAdmitsStarts } from "../src/scheduler";
import { saveAndStartWorkSteps } from "../src/work-start";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { runProof } from "./proofs/harness";
import nativeWorkMerged from "./proofs/native-work-merged";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const WORKSPACE = "01JZSTANDALONE00000000000W";
const ADMIN = "01JZSTANDALONE00000000000U";

const saved = { ...process.env };
const roots: string[] = [];
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A workspace that a GitHub sign-in claims: no Linear organization, one admin, one repository. */
async function standaloneWorkspace(db: Db) {
  await db.transaction(function* (q) {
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
        checkedAt: 1,
      }),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUserTeam)
        .values({ workspaceId: WORKSPACE, userId: ADMIN, teamId: standaloneTeamId(WORKSPACE) }),
    );
    yield* q.exec(
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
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
  const started = await db.transaction((q) =>
    saveAndStartWorkSteps(q, {
      actor: { workspaceId: WORKSPACE, userId: ADMIN },
      idempotencyKey: "standalone-start",
      title: "Sort widgets by colour",
      brief: "Sort the widget list by colour.",
      repository: "acme/widgets",
      mode: "code",
    }),
  );
  if (!started.ok) throw new Error(started.refusal.message);
  return started.item.id;
}

function linearItem(db: Db, id: string) {
  return seed(db, (q) =>
    q.orm.insert(q.t.workItem).values({
      id,
      delegationId: id,
      linearIssueId: `issue-${id}`,
      linearIdentifier: "ACME-1",
      title: id,
      state: "merge_queue",
      branchName: `paws/${id}`,
      position: 0,
      createdAt: 0,
    }),
  );
}

test("starts are let through with GitHub sign-in and no Linear, and held with neither", () => {
  expect(workspaceAdmitsStarts({ workspace: true, githubSignIn: true, linear: null })).toBe(true);
  expect(workspaceAdmitsStarts({ workspace: true, githubSignIn: false, linear: null })).toBe(false);
  expect(workspaceAdmitsStarts({ workspace: false, githubSignIn: true, linear: null })).toBe(false);
  expect(workspaceAdmitsStarts({ workspace: false, githubSignIn: false, linear: null })).toBe(
    false,
  );
});

test("a workspace with Linear keeps needing Linear's issue lifecycle to start work", () => {
  for (const githubSignIn of [true, false]) {
    expect(
      workspaceAdmitsStarts({ workspace: true, githubSignIn, linear: { issueLifecycle: true } }),
    ).toBe(true);
    expect(
      workspaceAdmitsStarts({ workspace: true, githubSignIn, linear: { issueLifecycle: false } }),
    ).toBe(false);
    expect(
      workspaceAdmitsStarts({ workspace: false, githubSignIn, linear: { issueLifecycle: true } }),
    ).toBe(false);
  }
});

test("admission lets work with no issue start with GitHub sign-in and no Linear", async () => {
  const { db, close } = await tempStore();
  try {
    const itemId = await standaloneWorkspace(db);
    const signedIn = createAdmission({
      db,
      workspace: workspaceAdmitsStarts({ workspace: true, githubSignIn: true, linear: null }),
    });
    expect(await signedIn.canStart(itemId)).toEqual({ ok: true });
    const neither = createAdmission({
      db,
      workspace: workspaceAdmitsStarts({ workspace: true, githubSignIn: false, linear: null }),
    });
    expect(await neither.canStart(itemId)).toEqual({ ok: false, held: "workspace" });
  } finally {
    await close();
  }
});

test("work with no issue passes the publication check whenever it may merge", async () => {
  const { db, close } = await tempStore();
  try {
    const itemId = await standaloneWorkspace(db);
    let mayMerge = true;
    const gate = createPublicationGate({
      store: db,
      linear: () => null,
      canMerge: async () => mayMerge,
    });
    expect(await gate.publicationReady(itemId, "publish")).toBe(true);
    expect(await gate.publicationReady(itemId, "merge")).toBe(true);
    mayMerge = false;
    expect(await gate.publicationReady(itemId, "merge")).toBe(false);
    expect(await gate.publicationReady("absent", "publish")).toBe(false);
  } finally {
    await close();
  }
});

test("with Linear connected, work with no issue is ready and a Linear item waits for sync", async () => {
  const { db, close } = await tempStore();
  try {
    const nativeId = await standaloneWorkspace(db);
    await linearItem(db, "linear-item");
    const asked: string[] = [];
    let synced = false;
    const gate = createPublicationGate({
      store: db,
      linear: () => ({
        publicationReady: async (itemId) => {
          asked.push(itemId);
          return synced;
        },
      }),
      canMerge: async () => true,
    });
    expect(await gate.publicationReady(nativeId, "merge")).toBe(true);
    expect(await gate.publicationReady("linear-item", "merge")).toBe(false);
    synced = true;
    expect(await gate.publicationReady("linear-item", "merge")).toBe(true);
    expect(asked).toEqual(["linear-item", "linear-item"]);
  } finally {
    await close();
  }
});

test("a Linear item never counts as ready while Linear is not reconciling", async () => {
  const { db, close } = await tempStore();
  try {
    await linearItem(db, "linear-item");
    const gate = createPublicationGate({
      store: db,
      linear: () => null,
      canMerge: async () => true,
    });
    expect(await gate.publicationReady("linear-item", "publish")).toBe(false);
    expect(await gate.publicationReady("linear-item", "merge")).toBe(false);
  } finally {
    await close();
  }
});

test("work started in Paws with GitHub sign-in and no Linear is pushed, merged and done", async () => {
  const { root, env } = throwawayEnvironment();
  roots.push(root);
  const { PATH: _path, ...rest } = env;
  Object.assign(process.env, rest);
  const result = await runProof("native-work-merged", nativeWorkMerged, root);
  expect(result.assertions.filter((entry) => !entry.passed)).toEqual([]);
}, 240_000);
