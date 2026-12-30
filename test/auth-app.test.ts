import { GitHubTokenError } from "../packages/plugin-github/src/host-fault";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  createGitHubTokenProvider,
  createGitHubInstallationCheck,
  MISSING_GITHUB_APP_MESSAGE,
  scriptedApp,
} from "./github-host";
import { isTransient } from "../src/core";
import {
  acquireOperationToken,
  createAppTokenProvider,
  createFetchGitHubClient,
  INSTALLATION_PERMISSIONS,
} from "../packages/plugin-github/src/github";
import {
  createGitHubRepositorySetup,
  createGitHubSetupCalls,
} from "../packages/plugin-github/src/host";
import { deadlineClock } from "./deadline-clock";

const key = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

test("repository work uses App installation tokens and the App bot identity", async () => {
  const scene = fixture();
  const provider = createGitHubTokenProvider({
    auth: "app",
    repo: "acme/widgets",
    appId: "99",
    installationId: "22",
    privateKeyPem: key,
    fetch: scene.options.fetch,
  });
  expect(provider.source).toBe("app");
  expect(await provider.token()).toBe("fake-installation-token");
  expect(await provider.user()).toEqual({ login: "paws-test[bot]", id: 88 });
  expect(await provider.botIdentity?.()).toEqual({
    appId: "99",
    login: "paws-test[bot]",
    id: 88,
  });
  expect(scene.calls.some((call) => call.path === "/user")).toBe(false);
});

test("missing App credentials fail with a message that names the GitHub App doc", () => {
  for (const missing of ["appId", "installationId", "privateKeyPem"] as const) {
    const config = {
      repo: "acme/widgets",
      appId: "99",
      installationId: "22",
      privateKeyPem: key,
      [missing]: null,
    };
    expect(() => createGitHubTokenProvider(config)).toThrow(MISSING_GITHUB_APP_MESSAGE);
  }
  expect(MISSING_GITHUB_APP_MESSAGE).toContain("docs/github-app.md");
  expect(() =>
    createGitHubTokenProvider({
      auth: "oauth" as never,
      repo: "acme/widgets",
      appId: "99",
      installationId: "22",
      privateKeyPem: key,
    }),
  ).toThrow('github.auth must be "app"');
});

test("installation checks use App authority without reading a saved human token", async () => {
  const scene = fixture();
  const check = createGitHubInstallationCheck({
    resolve: scriptedApp(key, "22"),
    fetch: scene.options.fetch,
  });
  expect(await check("acme/widgets", "write", new AbortController().signal)).toBe(true);
  expect(scene.calls.some((call) => call.path === "/user")).toBe(false);
});

test("installation checks reject revoked, foreign and permission-reduced installations", async () => {
  for (const failure of ["installation", "permissions"] as const) {
    const scene = fixture(failure);
    const check = createGitHubInstallationCheck({
      resolve: scriptedApp(key, "22"),
      fetch: scene.options.fetch,
    });
    expect(await check("acme/widgets", "write", new AbortController().signal)).toBe(false);
  }
  const scene = fixture();
  const check = createGitHubInstallationCheck({
    resolve: scriptedApp(key, "23"),
    fetch: scene.options.fetch,
  });
  expect(await check("acme/widgets", "write", new AbortController().signal)).toBe(false);
});

test("a rejected App key fails the installation check instead of reporting a missing installation", async () => {
  const scene = fixture("key");
  const check = createGitHubInstallationCheck({
    resolve: scriptedApp(key, "22"),
    fetch: scene.options.fetch,
  });
  const error = await check("acme/widgets", "write", new AbortController().signal).catch(
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(
    "GitHub rejected the GitHub App key configured on the Paws server.",
  );
  expect(error).not.toBeInstanceOf(GitHubTokenError);
  expect(isTransient(error)).toBe(false);
});

function fixture(failure?: "client" | "installation" | "permissions" | "key") {
  const calls: { path: string; token: string | null }[] = [];
  const options = {
    async fetch(input: string, init?: RequestInit): Promise<Response> {
      const url = new URL(input);
      const token = new Headers(init?.headers).get("authorization");
      calls.push({ path: url.pathname, token });
      if (url.pathname === "/app" && failure === "key")
        return Response.json({ message: "A JSON web token could not be decoded" }, { status: 401 });
      if (url.pathname === "/app")
        return Response.json({
          id: 99,
          slug: "paws-test",
          client_id: failure === "client" ? "another-client" : "Iv1.fake-app",
        });
      if (url.pathname === "/repos/acme/widgets/installation")
        return failure === "installation"
          ? new Response(null, { status: 404 })
          : Response.json({ id: 22 });
      if (url.pathname === "/app/installations/22/access_tokens") {
        expect(JSON.parse(String(init?.body))).toEqual({
          repositories: ["widgets"],
          permissions: {
            ...INSTALLATION_PERMISSIONS,
            actions: "read",
            workflows: "write",
            statuses: "read",
          },
        });
        return Response.json(
          {
            token: "fake-installation-token",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            repository_selection: "selected",
            repositories: [{ name: "widgets", full_name: "acme/widgets" }],
            permissions: {
              ...INSTALLATION_PERMISSIONS,
              issues: failure === "permissions" ? "read" : "write",
            },
          },
          { status: 201 },
        );
      }
      if (decodeURIComponent(url.pathname) === "/users/paws-test[bot]") {
        expect(token).toBe("Bearer fake-installation-token");
        return Response.json({ login: "paws-test[bot]", id: 88, type: "Bot" });
      }
      throw new Error(`Unexpected fake GitHub request ${input}`);
    },
  };
  return { options, calls };
}

test.each(["app setup", "repository setup", "installation", "operation", "provider"])(
  "%s requests keep the GitHub deadline and earlier cancellation",
  async (path) => {
    const timer = deadlineClock(60_000);
    const app = await scriptedApp(key, "22")();
    for (const finish of ["healthy", "deadline", "cancel"]) {
      const owner = new AbortController();
      const started = Promise.withResolvers<AbortSignal>();
      const release = Promise.withResolvers<void>();
      const { options } = fixture();
      const fetch = async (url: string, init?: RequestInit) => {
        if (path !== "installation" || url.endsWith("/access_tokens")) {
          const signal = init!.signal!;
          started.resolve(signal);
          signal.addEventListener("abort", () => release.reject(signal.reason), { once: true });
          await release.promise;
        }
        return options.fetch(url, init);
      };
      const run = () => {
        const signal = owner.signal;
        if (path === "app setup")
          return createGitHubSetupCalls(fetch as typeof globalThis.fetch).registration(app, signal);
        if (path === "repository setup")
          return createGitHubRepositorySetup(fetch as typeof globalThis.fetch).discover(
            app,
            [],
            signal,
          );
        if (path === "installation")
          return createGitHubInstallationCheck({ resolve: async () => app, fetch })(
            "acme/widgets",
            "write",
            signal,
          );
        const client = createFetchGitHubClient((url, init) => fetch(String(url), init));
        const input = { ...app, client, owner: "acme", repo: "widgets", signal };
        const tokenProvider = path === "provider" ? createAppTokenProvider(input) : undefined;
        return acquireOperationToken({ ...input, tokenProvider }, "pr");
      };
      const pending = run();
      const received = await started.promise;
      timer.advance(59_999);
      expect(received.aborted).toBe(false);
      if (finish === "healthy") {
        release.resolve();
        expect(await pending).toBeTruthy();
      } else {
        if (finish === "cancel") owner.abort(new Error("stopped early"));
        else timer.advance(1);
        expect(received.aborted).toBe(true);
        await expect(pending).rejects.toThrow(finish === "cancel" ? "stopped early" : "Timed out");
      }
    }
  },
);
