import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createCodeHostContext, createWorkspaceGitHubActivation } from "../src/auth";
import { createGitHubCodeHost } from "../packages/plugin-github/src/host";
import { saveGitHubAppFields } from "../src/config";
import { secretFileExists } from "../src/credentials";
import type { Db } from "../src/db";
import type { GitHubClient } from "../packages/plugin-github/src/github";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const NOW = Date.UTC(2026, 0, 2);
const WORKSPACES = [
  { id: "ws-a", secretId: "secret-a", installationId: "41", repository: "acme/widgets" },
  { id: "ws-b", secretId: "secret-b", installationId: "42", repository: "bravo/gadgets" },
];
const APP = {
  appId: "11",
  clientId: "app-client",
  clientSecret: "client-secret-marker",
  privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string,
};

let db: Db;
let home: string;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await tempStore());
  home = tempHome();
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  await saveGitHubAppFields(home, { ...APP, webhookSecret: "old-secret" });
  // Invariant: Rows and secrets as Paws stored them before the code host plugin, with no step to connect again.
  const activation = createWorkspaceGitHubActivation(db, home);
  for (const { id, secretId, installationId, repository } of WORKSPACES) {
    await activation.save(secretId, { ...APP, installationId, generation: 1 });
    await seed(
      db,
      (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id, linearOrganizationId: `org-${id}`, name: id, createdAt: 0 }),
      (q) =>
        q.orm
          .insert(q.t.workspaceRepository)
          .values({ workspaceId: id, repository, teamId: `team-${id}` }),
      (q) =>
        q.orm.insert(q.t.workspaceGithubConnection).values({
          workspaceId: id,
          generation: 1,
          secretId,
          installationId,
          repositories: JSON.stringify([repository]),
        }),
    );
  }
});
afterEach(async () => {
  await close();
  rmSync(home, { recursive: true, force: true });
});

/* Why: GitHub answers a repository list by the token, and gives each installation its own token. */
const client: GitHubClient = {
  async request({ path, token }) {
    const minted = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (minted)
      return {
        status: 201,
        body: { token: `ghs_${minted[1]}`, expires_at: LATER, permissions: { metadata: "read" } },
      };
    if (path.startsWith("/installation/repositories")) {
      const own = WORKSPACES.filter(({ installationId }) => token === `ghs_${installationId}`);
      const repositories = own.map(({ repository }) => ({
        owner: { login: repository.split("/")[0] },
        name: repository.split("/")[1],
        full_name: repository,
        clone_url: `https://github.com/${repository}.git`,
        default_branch: "main",
        private: true,
      }));
      return { status: 200, body: { total_count: repositories.length, repositories } };
    }
    throw new Error(`GitHub has no scripted answer for ${path}`);
  },
};
const LATER = new Date(NOW + 3_600_000).toISOString();

const setup = () => ({
  plugin: createGitHubCodeHost({ client }),
  context: createCodeHostContext({ db, home, now: () => NOW }),
});

function delivery(secret: string, installationId: string, repository: string) {
  const payload = {
    action: "opened",
    installation: { id: Number(installationId) },
    repository: { full_name: repository },
    pull_request: { number: 7 },
  };
  const body = Buffer.from(JSON.stringify(payload));
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return {
    headers: {
      "x-github-event": "pull_request",
      "x-github-delivery": "delivery-1",
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
    receivedAtMs: NOW,
  };
}

test("connections stored before the plugin each show only their own repositories and events", async () => {
  const { plugin, context } = setup();
  const connections = await context.connections.list();
  expect(connections.map(({ id }) => id).sort()).toEqual(["ws-a", "ws-b"]);
  for (const { id, installationId, repository } of WORKSPACES) {
    const connection = connections.find((found) => found.id === id)!;
    expect(connection).toMatchObject({ workspaceId: id, repositories: [repository] });
    expect(await plugin.host(context, connection).repositories()).toEqual({
      state: "ready",
      value: [{ id: repository, defaultBranch: "main", private: true }],
    });
    expect(
      await plugin.webhook!(context, delivery("old-secret", installationId, repository)),
    ).toEqual({
      verified: true,
      deliveryId: "delivery-1",
      connection: id,
      delivery: {
        event: "pull_request",
        repository,
        pullNumber: 7,
        detail: expect.objectContaining({ kind: "change" }),
      },
      events: [{ kind: "change", change: { repository, number: 7 } }],
    });
  }
  expect(
    await plugin.webhook!(context, delivery("old-secret", "99", "nobody/connected")),
  ).toMatchObject({ verified: true, connection: null });
});

test("while the webhook secret changes the old and the new one both count, and no other", async () => {
  const { plugin, context } = setup();
  const answer = (secret: string) =>
    plugin.webhook!(context, delivery(secret, "41", "acme/widgets"));
  expect(await answer("new-secret")).toEqual({ verified: false, reason: "bad_signature" });
  await context.shared.saveSecret("pending-webhook-secret", "new-secret");
  for (const secret of ["old-secret", "new-secret"])
    expect(await answer(secret)).toMatchObject({ verified: true, connection: "ws-a" });
  expect(await answer("wrong-secret")).toEqual({ verified: false, reason: "bad_signature" });
});

test("disconnecting removes that connection's stored secret and nothing else", async () => {
  const { plugin, context } = setup();
  const [a, b] = WORKSPACES.map(({ secretId }) =>
    join(home, "secrets", `github-connect-${secretId}`),
  );
  const before = await context.connections.list();
  const other = before.find(({ id }) => id === "ws-b")!;
  const otherSecret = await context.connections.secret("ws-b");
  await plugin.disconnect(
    context,
    before.find(({ id }) => id === "ws-a")!,
  );

  expect(await context.connections.list()).toEqual([other]);
  expect(await context.connections.secret("ws-a")).toBeNull();
  expect([secretFileExists(a!), secretFileExists(b!)]).toEqual([false, true]);
  expect(await context.connections.secret("ws-b")).toBe(otherSecret);
  expect(await context.shared.settings()).toEqual({ appId: "11", clientId: "app-client" });
  for (const [name, value] of [
    ["private-key", APP.privateKeyPem],
    ["client-secret", APP.clientSecret],
    ["webhook-secret", "old-secret"],
  ] as const)
    expect(await context.shared.secret(name)).toBe(value);
  const repositories = await db.run((q) =>
    q.all(q.orm.select({ name: q.t.workspaceRepository.repository }).from(q.t.workspaceRepository)),
  );
  expect(repositories.map(({ name }) => name).sort()).toEqual(["acme/widgets", "bravo/gadgets"]);
});
