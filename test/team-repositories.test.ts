import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createWorkspaceGitHubActivation } from "../src/auth";
import { listRepositoryCandidatesSteps, refreshRepositoryCatalog, type Db } from "../src/db";
import { seed as insert } from "./pglite-fixtures";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { startWorkFromIssue } from "../src/work-start";
import { seedTestWorkspace, TEST_STARTER, TEST_WORKSPACE, testWorkItem } from "./start-work";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();

const closers = new Map<Db, () => Promise<void>>();

async function seed() {
  const { db, close } = await tempStore();
  closers.set(db, close);
  await insert(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: TEST_WORKSPACE,
        linearOrganizationId: null,
        name: "Workspace",
        createdAt: 0,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: TEST_WORKSPACE, repository: "acme/linked", teamId: "limited" }),
  );
  return db;
}

test("the workspace GitHub App resolves a repository found in the access catalog", async () => {
  const db = await seed();
  const home = tempHome();
  try {
    mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
    const activation = createWorkspaceGitHubActivation(db, home, {});
    activation.save("secret-1", {
      appId: "1",
      clientId: "client",
      clientSecret: "client-secret",
      privateKeyPem: PEM,
      installationId: "42",
      generation: 0,
    });
    await insert(db, (q) =>
      q.orm.insert(q.t.workspaceGithubConnection).values({
        workspaceId: TEST_WORKSPACE,
        generation: 1,
        secretId: "secret-1",
        installationId: "42",
        repositories: JSON.stringify(["acme/linked"]),
      }),
    );
    await refreshRepositoryCatalog(db, async () => [
      {
        owner: "acme",
        repo: "paws-app",
        remoteUrl: "https://github.com/acme/paws-app.git",
        defaultBranch: "main",
      },
    ]);
    expect(await activation.resolve("acme/paws-app")).toMatchObject({ installationId: "42" });
    expect(await activation.resolve("acme/linked")).toMatchObject({ installationId: "42" });
    await expect(activation.resolve("acme/unknown")).rejects.toThrow();
  } finally {
    await closers.get(db)!();
  }
});

async function candidates(db: Db, teamId: string | null) {
  await seedTestWorkspace(db);
  const issue = { provider: "tracker", externalId: "issue", key: "ENG-1" };
  expect(
    await startWorkFromIssue(db, {
      issue,
      instance: "tracker",
      eventKey: "start:issue",
      brief: {
        key: issue.key,
        title: "Fix the thing",
        description: null,
        team: teamId === null ? null : { id: teamId, name: "Team" },
      },
      owner: { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER },
    }),
  ).toEqual({ kind: "started" });
  const { id } = (await testWorkItem(db, issue.key))!;
  await refreshRepositoryCatalog(db, async () =>
    ["paws-app", "Linked"].map((repo) => ({
      owner: "acme",
      repo,
      remoteUrl: `https://github.com/acme/${repo}.git`,
      defaultBranch: "main",
    })),
  );
  const found = await db.run((q) => listRepositoryCandidatesSteps(q, { id, sessionKey: null }, []));
  return found.map(({ owner, repo }) => `${owner}/${repo}`).toSorted();
}

test("work from an issue of a team with linked repositories may only use those", async () => {
  const db = await seed();
  try {
    expect(await candidates(db, "limited")).toEqual(["acme/Linked"]);
  } finally {
    await closers.get(db)!();
  }
});

test.each(["open", null])(
  "work from an issue of team %s, without linked repositories, may use any repository Paws can access",
  async (team) => {
    const db = await seed();
    try {
      expect(await candidates(db, team)).toEqual(["acme/Linked", "acme/paws-app"]);
    } finally {
      await closers.get(db)!();
    }
  },
);
