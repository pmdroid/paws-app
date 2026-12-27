import { expect, test } from "bun:test";
import { createLiveStatusProvider } from "../src/dashboard";
import { getWorkItemScopeSteps } from "../src/db";
import { refreshWorkFromIssue, startWorkFromIssue } from "../src/work-start";
import { tempStore } from "./pglite";
import { seedTestWorkspace, TEST_STARTER, TEST_WORKSPACE, testWorkItem } from "./start-work";

type Scope = { project?: { id: string; name: string } | null; labels?: string[] };

const RUNTIMES = { id: "runtimes", name: "Runner runtimes" };
const LINEAR = { id: "linear", name: "Linear projects" };

const issue = { provider: "tracker", externalId: "issue", key: "PAS-608" };

const content = (scope: Scope) => ({
  issue,
  brief: { key: "PAS-608", title: "Ship mise", description: null, ...scope },
});

async function started(scope: Scope) {
  const { db, close } = await tempStore();
  await seedTestWorkspace(db);
  expect(
    await startWorkFromIssue(db, {
      ...content(scope),
      instance: "tracker",
      eventKey: "start:issue",
      owner: { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER },
    }),
  ).toEqual({ kind: "started" });
  const { id } = (await testWorkItem(db, "PAS-608"))!;
  return {
    close,
    changed: (next: Scope | null) =>
      refreshWorkFromIssue(db, {
        instance: "tracker",
        issue,
        read: async () => next && content(next),
      }),
    projectOf: async () =>
      (await createLiveStatusProvider(db).issues()).issues.find((row) => row.id === "PAS-608")
        ?.project,
    labelsOf: async () => (await db.run((q) => getWorkItemScopeSteps(q, id)))?.labels,
  };
}

test("work started from an issue in a project shows that project, and work without one shows none", async () => {
  for (const project of [RUNTIMES, null]) {
    const f = await started({ project });
    try {
      expect(await f.projectOf()).toEqual(project);
    } finally {
      await f.close();
    }
  }
});

test("an issue that moves to another project moves its work, and one read as gone changes nothing", async () => {
  const f = await started({ project: RUNTIMES });
  try {
    await f.changed({ project: LINEAR });
    expect(await f.projectOf()).toEqual(LINEAR);
    await f.changed(null);
    expect(await f.projectOf()).toEqual(LINEAR);
    await f.changed({ project: null });
    expect(await f.projectOf()).toBeNull();
  } finally {
    await f.close();
  }
});

test("work keeps the issue's labels, trimmed and without repeats, and follows their changes", async () => {
  const f = await started({ labels: ["needs deploy", " Backend ", "backend"] });
  try {
    expect(await f.labelsOf()).toEqual(["needs deploy", "Backend"]);
    await f.changed({ labels: ["Backend", "repo:web"] });
    expect(await f.labelsOf()).toEqual(["Backend", "repo:web"]);
    await f.changed({ labels: [] });
    expect(await f.labelsOf()).toEqual([]);
  } finally {
    await f.close();
  }
});
