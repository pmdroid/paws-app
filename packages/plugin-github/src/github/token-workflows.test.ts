import { GitHubTokenError } from "../../../../src/git";
import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "bun:test";
import { createMetricsRecorder } from "../../../../src/metrics";
import { mintInstallationToken } from "./token";
import { INSTALLATION_PERMISSIONS, type GitHubClient } from "./types";

const PRIVATE_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).privateKey as string;

function granted(permissions: Record<string, string>, now = Date.now()) {
  return {
    token: "ghs_scoped",
    expires_at: new Date(now + 60 * 60 * 1000).toISOString(),
    repository_selection: "selected",
    repositories: [{ name: "paws-app", full_name: "pmdroid/paws-app" }],
    permissions: { ...permissions, metadata: "read" },
  };
}

let nextInstallation = Math.floor(Math.random() * 1_000_000_000);

function installation(refused: string[] = [], clock = { now: Date.now() }) {
  const id = String((nextInstallation += 1));
  const requested: Record<string, string>[] = [];
  const client: GitHubClient = {
    async request(req) {
      const permissions = (req.body as { permissions: Record<string, string> }).permissions;
      requested.push(permissions);
      if (refused.some((key) => permissions[key]))
        return {
          status: 422,
          body: { message: "The permissions requested are not granted to this installation." },
        };
      return { status: 201, body: granted(permissions, clock.now) };
    },
  };
  return { client, requested, id };
}

function mint(
  client: GitHubClient,
  installationId: string,
  access?: "read" | "write",
  now?: number,
) {
  return mintInstallationToken({
    client,
    appId: "99",
    installationId,
    privateKeyPem: PRIVATE_KEY,
    owner: "pmdroid",
    repo: "paws-app",
    ...(access ? { access } : {}),
    ...(now === undefined ? {} : { now: new Date(now) }),
  });
}

test("a write token asks for Actions read and workflows so Paws can read logs and push workflow files", async () => {
  const { client, requested, id } = installation();
  await mint(client, id);
  expect(requested).toEqual([
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write", statuses: "read" },
  ]);
});

test("an installation without workflows gets a token without it, and is not asked again", async () => {
  const { client, requested, id } = installation(["workflows"]);
  expect((await mint(client, id)).token).toBe("ghs_scoped");
  await mint(client, id);
  expect(requested).toEqual([
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", statuses: "read" },
  ]);
});

test("an installation without Actions gets a token without it, and is not asked again", async () => {
  const { client, requested, id } = installation(["actions"]);
  expect((await mint(client, id)).token).toBe("ghs_scoped");
  await mint(client, id);
  expect(requested).toEqual([
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, actions: "read" },
    { ...INSTALLATION_PERMISSIONS, workflows: "write", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, workflows: "write", statuses: "read" },
  ]);
});

test("a read token never asks for workflows", async () => {
  const { client, requested, id } = installation();
  await mint(client, id, "read");
  expect(requested).toEqual([{ contents: "read", metadata: "read" }]);
});

test.each([201, 403, 404, 422])(
  "token response %i records missing installations only on 404",
  async (status) => {
    const metrics = createMetricsRecorder();
    const { id } = installation();
    const minted = mintInstallationToken({
      client: {
        async request() {
          return { status, body: granted(INSTALLATION_PERMISSIONS) };
        },
      },
      appId: "99",
      installationId: id,
      privateKeyPem: PRIVATE_KEY,
      owner: "pmdroid",
      repo: "paws-app",
      metrics,
    });
    if (status === 201) expect((await minted).token).toBe("ghs_scoped");
    else
      await expect(minted).rejects.toThrow(
        new GitHubTokenError(`installation token request failed with status ${status}`),
      );
    expect(
      metrics.drain(Infinity).map(({ name, labels, count }) => ({ name, labels, count })),
    ).toEqual(
      status === 404
        ? [{ name: "github.installation_missing", labels: { installation: id }, count: 1 }]
        : [],
    );
  },
);

test("an installation that drops workflows after a token was minted falls back to fewer permissions", async () => {
  const refused: string[] = [];
  const { client, requested, id } = installation(refused);
  await mint(client, id);
  refused.push("workflows");
  expect((await mint(client, id)).token).toBe("ghs_scoped");
  await mint(client, id);
  expect(requested).toEqual([
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", statuses: "read" },
  ]);
});

test("an installation that accepts Actions later gets it in a token after an hour", async () => {
  const clock = { now: Date.parse("2026-11-29T12:00:00Z") };
  const refused = ["actions"];
  const { client, requested, id } = installation(refused, clock);
  await mint(client, id, "write", clock.now);
  refused.length = 0;
  clock.now += 59 * 60 * 1000;
  await mint(client, id, "write", clock.now);
  clock.now += 60 * 60 * 1000;
  await mint(client, id, "write", clock.now);
  expect(requested.slice(-2)).toEqual([
    { ...INSTALLATION_PERMISSIONS, workflows: "write", statuses: "read" },
    { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write", statuses: "read" },
  ]);
});

test("an installation minting more often than hourly still asks again for permissions after an hour", async () => {
  const clock = { now: Date.parse("2026-11-29T12:00:00Z") };
  const refused = ["actions"];
  const { client, requested, id } = installation(refused, clock);
  await mint(client, id, "write", clock.now);
  clock.now += 50 * 60 * 1000;
  await mint(client, id, "write", clock.now);
  refused.length = 0;
  clock.now += 11 * 60 * 1000;
  await mint(client, id, "write", clock.now);
  expect(requested.at(-1)).toEqual({
    ...INSTALLATION_PERMISSIONS,
    actions: "read",
    workflows: "write",
    statuses: "read",
  });
});
