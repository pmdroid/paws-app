import { githubSignIn } from "./github-sign-in";
import { tempStore } from "./pglite";
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { createFakeGitReader } from "../src/closeout-spec";
import { doctorChecks, realProbe } from "../src/doctor";
import { startPaws } from "../src/index";
import { migratedHome, tempHome, withHomeStore } from "./helpers";
import { installPackagedPlugin, storePlugin } from "./packaged-plugin";
import { seed } from "./pglite-fixtures";
import { saveGitHubAppFields } from "../src/config";
import { saveSecret } from "../src/credentials";
import { replaceSetting } from "../src/db";

const githubEnv = (home: string) => ({
  PAWS_HOME: home,
  PAWS_HOST: "127.0.0.1",
  PAWS_PORT: "0",
  PAWS_PUBLIC_DASHBOARD: "1",
  PAWS_PUBLIC_TLS: "proxy",
  PAWS_PUBLIC_URL: "https://paws.example",
  PAWS_SIGN_IN: "github",
  PATH: process.env.PATH ?? "",
});

test("a workspace with no Linear connection starts and Doctor fails no Linear row", async () => {
  const env = githubEnv(tempHome());
  const paws = await startPaws(env);
  try {
    const response = await fetch(`http://127.0.0.1:${paws.server.port}/health`, {
      headers: { host: "paws.example" },
    });
    expect(response.status).toBe(200);
    const probe = await realProbe(env, paws.store, createFakeGitReader());
    const checks = doctorChecks(probe);
    expect(checks.filter((check) => check.name.startsWith("linear"))).toEqual([]);
    expect(checks.find((check) => check.name === "workspace")).toMatchObject({
      ok: false,
      detail: "no admin has signed in with GitHub yet",
    });
  } finally {
    await paws.stop();
  }
}, 60_000);

test("with GitHub, an installed GitHub Issues gets the repositories it was switched on for", async () => {
  const home = await migratedHome();
  const repository = "demo/tools";
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const secrets = { clientSecret: "fixture", privateKeyPem, webhookSecret: "fixture" };
  const app = { appId: "9", installationId: "8", clientId: "client", ...secrets };
  await saveGitHubAppFields(home, app);
  await saveSecret(join(home, "secrets/github-connect-fake"), JSON.stringify(app));
  const code = `export default () => ({
    codeHost: "github",
    create({ instance, repository }) { globalThis.trackedBy = repository; throw new Error(instance); },
    definition: { kind: "issue-provider", name: "github-issues", apiVersion: 1,
      implementationVersion: "1.0.0", needs: [], configSchema: { type: "object" } },
  });`;
  await withHomeStore(home, async (db) => {
    const { appId, installationId } = app;
    const saved = { appId, installationId, repository, repositoryId: 55, generation: 0, since: 0 };
    await seed(
      db,
      (q) => q.orm.insert(q.t.workspace).values({ id: "w", name: "Demo", createdAt: 0 }),
      (q) =>
        q.orm.insert(q.t.workspaceRepository).values({ workspaceId: "w", repository, teamId: "t" }),
      (q) =>
        q.orm.insert(q.t.workspaceGithubConnection).values({
          ...{ workspaceId: "w", installationId: "8", secretId: "fake" },
          repositories: JSON.stringify([repository]),
        }),
    );
    await replaceSetting(db, "github-issues.v1:w", null, JSON.stringify([saved]));
    const manifest = {
      ...{ format: 1, package: "@pmdroid/paws-plugin-github-issues", version: "1.0.0" },
      ...{ id: "github-issues", kind: "issue-provider", label: "GitHub Issues", apiVersion: 1 },
      ...{ needs: [], entry: "plugin.js", sha256: createHash("sha256").update(code).digest("hex") },
    };
    // Why: GitHub Issues is stored first, so this also shows that the order doesn't matter.
    await storePlugin(db, manifest, new TextEncoder().encode(code));
    await installPackagedPlugin(db, "github");
  });
  await (await startPaws(githubEnv(home))).stop();
  expect(globalThis).toHaveProperty("trackedBy", repository);
}, 60_000);

test("GitHub setup and an invitation admit two members without Linear", async () => {
  const { db, close } = await tempStore();
  try {
    const { principal, member } = await githubSignIn(db, tempHome());
    expect(principal.role).toBe("admin");
    expect(member).toMatchObject({ workspaceId: principal.workspaceId, role: "member" });
    expect(member.userId).not.toBe(principal.userId);
  } finally {
    await close();
  }
});

test("an existing workspace without GitHub sign-in cannot be claimed as an empty Paws", async () => {
  const home = await migratedHome();
  await withHomeStore(home, (db) =>
    seed(db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "old", name: "Existing", linearOrganizationId: "org", createdAt: 1 }),
    ),
  );
  const launch = async () => {
    const paws = await startPaws(githubEnv(home));
    await paws.stop();
  };
  await expect(launch()).rejects.toThrow(
    "This database already has a workspace without GitHub sign-in.",
  );
}, 60_000);
