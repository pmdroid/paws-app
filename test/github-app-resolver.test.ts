import { afterEach, expect, test } from "bun:test";
import { createHmac, createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodeHostContext, createWorkspaceGitHubActivation } from "../src/auth";
import {
  gitHubWebhookSecret,
  validateGitHubAppFields,
  loadGitHubAppCredentials,
  loadRuntime,
} from "../src/config";
import { readSecretFile, saveSecret } from "../src/credentials";
import type { Db } from "../src/db";
import { startServer } from "../src/server";
import { createGitHubInstallationCheck, gitHubHost } from "./github-host";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const pem = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), "paws-github-app-"));
  homes.push(dir);
  mkdirSync(join(dir, "secrets"), { recursive: true, mode: 0o700 });
  return dir;
}

const record = (dir: string, value: Record<string, unknown>) =>
  saveSecret(join(dir, "secrets", "github-browser-app.json"), JSON.stringify(value));

const savedApp = (key: string, webhookSecret: string) => ({
  appId: "11",
  clientId: "settings-client",
  clientSecret: "settings-secret-marker",
  privateKeyPem: key,
  webhookSecret,
  installationId: null,
});

test("GitHub App settings are read only from Paws, including the webhook secret", async () => {
  const dir = tempHome();
  writeFileSync(join(dir, "env.pem"), pem(), { mode: 0o600 });
  const env = {
    PAWS_HOME: dir,
    GITHUB_APP_ID: "22",
    PAWS_GITHUB_CLIENT_ID: "env-client",
    PAWS_GITHUB_CLIENT_SECRET: "env-secret-marker",
    GITHUB_APP_INSTALLATION_ID: "42",
    GITHUB_APP_PRIVATE_KEY_PATH: join(dir, "env.pem"),
    GITHUB_WEBHOOK_SECRET: "env-webhook-marker",
  };
  expect(loadRuntime(env).env).toMatchObject({ githubAppId: null, githubWebhookSecret: null });
  const app = savedApp(pem(), "settings-webhook-marker");
  await record(dir, app);
  expect(loadRuntime(env).env).toMatchObject({
    githubAppId: "11",
    githubWebhookSecret: app.webhookSecret,
  });
  expect(loadGitHubAppCredentials(dir)).toEqual(app);
});

test("the setup form requires all five App fields and never echoes invalid credentials", () => {
  const { installationId: _, ...app } = savedApp(pem(), "settings-webhook-marker");
  expect(validateGitHubAppFields(app)).toEqual(app);
  for (const patch of [
    { appId: "-1" },
    { clientId: "" },
    { clientSecret: " " },
    { privateKeyPem: "not a key" },
    { webhookSecret: "" },
    { privateKeyPath: "/tmp/key" },
  ]) {
    expect(() => validateGitHubAppFields({ ...app, ...patch })).toThrow(
      /^Enter a numeric App ID, an RSA private key in PEM format, a webhook secret, an OAuth client ID and an OAuth client secret\.$/,
    );
  }
});

test("an invalid stored key is unavailable and a key path is ignored", async () => {
  const dir = tempHome();
  const privateKeyPath = join(dir, "key.pem");
  writeFileSync(privateKeyPath, pem(), { mode: 0o600 });
  await record(dir, { ...savedApp("bad", "settings-webhook-marker"), privateKeyPath });
  expect(loadGitHubAppCredentials(dir)?.privateKeyPem).toBeNull();
  expect(() => createWorkspaceGitHubActivation({} as Db, dir).template()).toThrow(
    "GitHub App key unavailable.",
  );
});

test("the legacy names are ignored and left intact", async () => {
  const dir = tempHome();
  const key = pem();
  writeFileSync(join(dir, "secrets", "legacy.pem"), key, { mode: 0o600 });
  await saveSecret(
    join(dir, "secrets", "github-app.json"),
    JSON.stringify({
      appId: "33",
      clientId: "legacy-client",
      clientSecret: "legacy-secret-marker",
      privateKeyPath: join(dir, "secrets", "legacy.pem"),
    }),
  );
  await saveSecret(join(dir, "secrets", "github-webhook"), "legacy-webhook-marker");
  expect(loadGitHubAppCredentials(dir)).toBeNull();
  expect(gitHubWebhookSecret(dir)).toBeNull();
  await record(dir, savedApp(key, "rotated-webhook-marker"));
  expect(gitHubWebhookSecret(dir)).toBe("rotated-webhook-marker");
  expect(readSecretFile(join(dir, "secrets", "github-webhook"))).toBe("legacy-webhook-marker");
});

test("webhook checks follow a Settings rotation without a restart", async () => {
  const dir = tempHome();
  const key = pem();
  await record(dir, savedApp(key, "first-webhook-marker"));
  await saveSecret(join(dir, "secrets", "github-webhook"), "standalone-webhook-marker");
  const server = startServer({
    port: 0,
    hostname: "127.0.0.1",
    webhooks: true,
    codeHost: gitHubHost({ home: dir }),
  });
  const post = (secret: string) => {
    const body = "{}";
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    return fetch(`http://127.0.0.1:${server.port}/webhooks/github`, {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${signature}` },
      body,
    }).then((response) => response.status);
  };
  try {
    expect(await post("standalone-webhook-marker")).toBe(401);
    expect(await post("first-webhook-marker")).toBe(400);
    await record(dir, savedApp(key, "second-webhook-marker"));
    expect(await post("first-webhook-marker")).toBe(401);
    expect(await post("second-webhook-marker")).toBe(400);
  } finally {
    await server.stop(true);
  }
});

async function rotatedConnection(server: Record<string, string> = {}) {
  const { db, close } = await tempStore();
  const dir = tempHome();
  const stored = {
    appId: "11",
    clientId: "app-client",
    clientSecret: "stored-secret-marker",
    privateKeyPem: pem(),
    installationId: "42",
    generation: 0,
  };
  const current = pem();
  await record(dir, {
    appId: "11",
    clientId: "app-client",
    clientSecret: "server-secret-marker",
    privateKeyPem: current,
    ...server,
  });
  const activation = createWorkspaceGitHubActivation(db, dir);
  await activation.save("secret-1", stored);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 0 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "ws", repository: "acme/widgets", teamId: "team" }),
    (q) =>
      q.orm.insert(q.t.workspaceGithubConnection).values({
        workspaceId: "ws",
        generation: 5,
        secretId: "secret-1",
        installationId: "42",
        repositories: JSON.stringify(["acme/widgets"]),
      }),
  );
  const reads = async () => [
    await activation.resolve("acme/widgets"),
    activation.connection("secret-1", 5),
  ];
  const listed = () => createCodeHostContext({ db, home: dir }).connections.list();
  return { close, dir, stored, current, activation, reads, listed };
}

test("stored connections use the server's current key and client secret for the same App", async () => {
  const f = await rotatedConnection();
  try {
    for (const app of await f.reads())
      expect(app).toEqual({
        ...f.stored,
        privateKeyPem: f.current,
        clientSecret: "server-secret-marker",
        generation: 5,
      });
    expect(await f.listed()).toMatchObject([
      { id: "ws", generation: 5, details: { installationId: "42" } },
    ]);
    expect((await f.listed())[0]!.details).not.toHaveProperty("appId");
  } finally {
    await f.close();
  }
});

test("stored connections keep their copy when the server names another App or has no key", async () => {
  for (const server of [
    { appId: "12" },
    { clientId: "other-client" },
    { privateKeyPem: "bad" },
  ] as Record<string, string>[]) {
    const f = await rotatedConnection(server);
    try {
      for (const app of await f.reads()) expect(app).toEqual({ ...f.stored, generation: 5 });
      expect((await f.listed())[0]!.details).toEqual({ installationId: "42", appId: "11" });
    } finally {
      await f.close();
    }
  }
});

test("a rotated key passes the installation check without a reconnect", async () => {
  const f = await rotatedConnection();
  try {
    const accepted = createPublicKey(f.current);
    const signed = (init?: RequestInit) => {
      const jwt = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
      const [header, payload, signature] = jwt.split(".");
      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${header}.${payload}`);
      return verifier.verify(accepted, signature ?? "", "base64url");
    };
    const check = createGitHubInstallationCheck({
      resolve: (repository) => f.activation.resolve(repository),
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/app")
          return signed(init)
            ? Response.json({ id: 11, slug: "paws", client_id: "app-client" })
            : new Response(null, { status: 401 });
        if (path === "/repos/acme/widgets/installation")
          return signed(init) ? Response.json({ id: 42 }) : new Response(null, { status: 401 });
        if (path === "/app/installations/42/access_tokens")
          return Response.json(
            {
              token: "installation-token",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              repository_selection: "selected",
              repositories: [{ name: "widgets", full_name: "acme/widgets" }],
              permissions: JSON.parse(String(init?.body)).permissions,
            },
            { status: 201 },
          );
        throw new Error(`Unexpected fake GitHub request ${path}`);
      },
    });
    expect(await check("acme/widgets", "read", new AbortController().signal)).toBe(true);
  } finally {
    await f.close();
  }
});
