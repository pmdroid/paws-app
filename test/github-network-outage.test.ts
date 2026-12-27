import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubInstallationCheck, environmentApp } from "./github-host";

const key = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DNS = "getaddrinfo ENOTFOUND api.github.com";

function scene() {
  const home = mkdtempSync(join(tmpdir(), "paws-github-outage-"));
  roots.push(home);
  const privateKeyPath = join(home, "app.pem");
  writeFileSync(privateKeyPath, key, { mode: 0o600 });
  const github = { mode: "ok" as "ok" | "dns" | "missing" | "5xx" | "429" | "refused" };
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(input).pathname;
    if (github.mode === "dns") throw new TypeError(DNS);
    if (github.mode === "5xx") return new Response("bad gateway", { status: 502 });
    if (github.mode === "429") return Response.json({ message: "slow down" }, { status: 429 });
    if (path === "/app") return Response.json({ id: 99, client_id: "Iv1.acme" });
    if (path === "/repos/acme/widgets/installation")
      return github.mode === "missing"
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : Response.json({ id: 22 });
    if (path === "/app/installations/22/access_tokens") {
      if (github.mode === "refused") return Response.json({ message: "nope" }, { status: 403 });
      const permissions = JSON.parse(String(init?.body)).permissions;
      return Response.json(
        {
          token: "fake-installation-token",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          repository_selection: "selected",
          repositories: [{ name: "widgets", full_name: "acme/widgets" }],
          permissions,
        },
        { status: 201 },
      );
    }
    throw new Error(`Unexpected fake GitHub request ${input}`);
  };
  const installation = createGitHubInstallationCheck({
    resolve: environmentApp(home, {
      PAWS_HOME: home,
      GITHUB_APP_ID: "99",
      GITHUB_APP_INSTALLATION_ID: "22",
      PAWS_GITHUB_CLIENT_ID: "Iv1.acme",
      PAWS_GITHUB_CLIENT_SECRET: "fake-secret",
      GITHUB_APP_PRIVATE_KEY_PATH: privateKeyPath,
    }),
    fetch,
  });
  return { github, installation };
}

test("a 5xx or 429 from GitHub is transient, not a repository the installation doesn't cover", async () => {
  const { github, installation } = scene();
  const { signal } = new AbortController();
  for (const mode of ["5xx", "429", "dns"] as const) {
    github.mode = mode;
    await expect(installation("acme/widgets", "read", signal)).rejects.toThrow();
  }
  for (const mode of ["missing", "refused"] as const) {
    github.mode = mode;
    expect(await installation("acme/widgets", "read", signal)).toBe(false);
  }
  github.mode = "ok";
  expect(await installation("acme/widgets", "read", signal)).toBe(true);
});
