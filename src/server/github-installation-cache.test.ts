import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "bun:test";
import { waitFor } from "../../test/wait-for";
import { createInstallationRepositoryCache } from "./github-installation-cache";

const PRIVATE_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).privateKey as string;

const app = {
  appId: "99",
  clientId: "client",
  clientSecret: "secret",
  privateKeyPem: PRIVATE_KEY,
  installationId: "22",
  generation: 1,
};

function installation() {
  const state = { mintStatus: 201, calls: [] as string[], now: Date.now() };
  const fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    state.calls.push(path);
    if (path === "/app/installations/22/access_tokens") {
      if (state.mintStatus !== 201)
        return new Response(JSON.stringify({ message: "Refused" }), { status: state.mintStatus });
      return new Response(
        JSON.stringify({
          token: "ghs_list",
          expires_at: new Date(state.now + 60 * 60 * 1000).toISOString(),
          permissions: { metadata: "read" },
        }),
        { status: 201 },
      );
    }
    return new Response(
      JSON.stringify({
        repositories: [
          {
            name: "widgets",
            owner: { login: "acme" },
            clone_url: "https://github.com/acme/widgets.git",
            default_branch: "main",
          },
        ],
      }),
    );
  }) as typeof globalThis.fetch;
  const cache = createInstallationRepositoryCache({ fetch, now: () => state.now });
  return { state, cache };
}

test("an uninstalled installation leaves the cache instead of being polled every sweep", async () => {
  const { state, cache } = installation();
  expect((await cache.list(app)).repositories).toEqual([
    { repository: "acme/widgets", private: false },
  ]);
  state.mintStatus = 404;
  state.now += 600_000;
  await cache.sweep();
  const polled = state.calls.length;
  state.now += 60_000;
  await cache.sweep();
  expect(state.calls.length).toBe(polled);
  await expect(cache.list(app)).rejects.toThrow("status 404");
});

test("a GitHub outage keeps the cached list and defers refresh until the hold clears", async () => {
  const { state, cache } = installation();
  await cache.list(app);
  state.mintStatus = 502;
  state.now += 600_000;
  await cache.sweep();
  const polled = state.calls.length;
  await cache.sweep();
  await cache.refresh(app.installationId);
  expect(state.calls.length).toBe(polled);
  expect((await cache.list(app)).repositories).toEqual([
    { repository: "acme/widgets", private: false },
  ]);
  state.now += 5 * 60_000;
  state.mintStatus = 201;
  await cache.sweep();
  expect(state.calls.length).toBeGreaterThan(polled);
});

test("a load that fails after a newer refresh succeeded leaves the refreshed entry cached", async () => {
  const mints: { status: number; release: () => void }[] = [];
  const now = Date.now();
  const fetch = (async (url: string | URL | Request) => {
    if (new URL(String(url)).pathname === "/app/installations/22/access_tokens") {
      const mint = { status: 201, release: () => {} };
      mints.push(mint);
      if (mints.length <= 2) await new Promise<void>((resolve) => (mint.release = resolve));
      if (mint.status !== 201)
        return new Response(JSON.stringify({ message: "Not Found" }), { status: mint.status });
      return new Response(
        JSON.stringify({
          token: "ghs_list",
          expires_at: new Date(now + 60 * 60 * 1000).toISOString(),
          permissions: { metadata: "read" },
        }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({ repositories: [] }));
  }) as typeof globalThis.fetch;
  const cache = createInstallationRepositoryCache({ fetch, now: () => now });
  const first = cache.list(app).catch((caught: unknown) => caught);
  await waitFor(() => mints.length === 1);
  const refreshed = cache.refresh("22");
  await waitFor(() => mints.length === 2);
  mints[1]!.release();
  await refreshed;
  mints[0]!.status = 404;
  mints[0]!.release();
  expect(await first).toBeInstanceOf(Error);
  expect((await cache.list(app)).repositories).toEqual([]);
  expect(mints).toHaveLength(2);
});
