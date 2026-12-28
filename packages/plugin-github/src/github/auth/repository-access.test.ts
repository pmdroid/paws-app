import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "bun:test";
import { isTransient, retryAfterMs, type HostAnswer } from "../../../../../src/core";
import { readyValue } from "../../../../../src/git";
import { isGitHubWorkspaceFault } from "../../../../../src/loop/host-fault";
import { GitHubHttpError, GitHubNetworkError, GitHubTokenError } from "../../host-fault";
import { AGENT_READ_PERMISSIONS } from "../types";
import { createAppTokenProvider } from "./provider";
import { createGitHubRepositoryAccess } from "./repository-access";

const NOW = 1_800_000_000_000;
const accessWith = (signIn: () => Promise<{ token: string; expiresAt: number }>) =>
  createGitHubRepositoryAccess({
    now: () => NOW,
    account: () => ({
      signIn,
      botIdentity: async () => ({ appId: "99", login: "paws-test[bot]", id: 88 }),
    }),
  });

test("GitHub access gives Git one address and one sign-in with its expiry", async () => {
  const asked: string[] = [];
  const access = createGitHubRepositoryAccess({
    account: ({ owner, repo }, mode) => ({
      async signIn(purpose) {
        asked.push(`${owner}/${repo} ${mode} ${purpose}`);
        return { token: "secret", expiresAt: NOW };
      },
    }),
  });
  expect(await access.gitAccess("acme/widgets", "write")).toEqual({
    state: "ready",
    value: {
      url: "https://github.com/acme/widgets.git",
      signIn: { username: "x-access-token", token: "secret", expiresAt: NOW },
    },
  });
  await access.gitAccess("acme/widgets", "read");
  expect(asked).toEqual(["acme/widgets write push", "acme/widgets read push"]);
  const signal = AbortSignal.abort(new Error("stopped"));
  await expect(access.gitAccess("acme/widgets", "read", { signal })).rejects.toThrow("stopped");
  expect(asked).toHaveLength(2);
});

test("the commit bot keeps the name and email that Paws already writes", async () => {
  const access = accessWith(async () => ({ token: "secret", expiresAt: NOW }));
  expect(await access.bot("acme/widgets")).toEqual({
    state: "ready",
    value: {
      login: "paws-test[bot]",
      name: "Paws",
      email: "88+paws-test[bot]@users.noreply.github.com",
    },
  });
});

test("a repository GitHub refuses and a GitHub without an answer stay different", async () => {
  const none = createGitHubRepositoryAccess({ account: () => null });
  expect(await none.gitAccess("acme/widgets", "write")).toEqual({
    state: "refused",
    message: "The GitHub App installation does not cover acme/widgets.",
  });
  const answer = (error: Error) =>
    accessWith(() => Promise.reject(error)).gitAccess("acme/widgets", "write");
  const response = (status: number, wait = {}) => ({ status, body: {}, ...wait });
  const thrown = (failed: HostAnswer<unknown>) => {
    try {
      return readyValue(failed);
    } catch (error) {
      return error;
    }
  };
  const denied = await answer(new GitHubHttpError(response(422), "no"));
  expect(denied.state).toBe("refused");
  expect(isTransient(thrown(denied))).toBe(false);
  expect(isGitHubWorkspaceFault(thrown(denied))).toBe(false);

  for (const error of [
    new GitHubHttpError(response(503), "down"),
    new GitHubNetworkError(new Error("offline")),
    new GitHubTokenError("sign-in", response(401)),
    new GitHubTokenError("sign-in", response(404)),
  ]) {
    const failed = await answer(error);
    expect(failed).toEqual({ state: "unavailable", message: error.message });
    expect(isTransient(thrown(failed))).toBe(true);
    expect(isGitHubWorkspaceFault(thrown(failed))).toBe(true);
  }

  const limited = await answer(
    new GitHubHttpError(response(429, { retryAfterMs: 60_000 }), "slow down"),
  );
  expect(limited).toMatchObject({ state: "unavailable", retryAt: NOW + 60_000 });
  expect(retryAfterMs(thrown(limited))).toBeGreaterThan(0);
  await expect(answer(new Error("GitHub integration replaced."))).rejects.toThrow("replaced");
});

test("the agent's token names one repository and only reads", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const asked: unknown[] = [];
  let grant: (permissions: Record<string, string>) => Record<string, string> = (same) => same;
  const app = createAppTokenProvider({
    client: {
      async request({ path, body }) {
        asked.push({ path, body });
        const { permissions } = body as { permissions: Record<string, string> };
        return {
          status: 201,
          body: {
            token: "synthetic-read",
            expires_at: new Date(NOW + 3_600_000).toISOString(),
            repository_selection: "selected",
            repositories: [{ name: "widgets", full_name: "acme/widgets" }],
            permissions: grant(permissions),
          },
        };
      },
    },
    appId: "99",
    installationId: "7",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    owner: "acme",
    repo: "widgets",
    now: () => new Date(NOW),
  });
  const access = createGitHubRepositoryAccess({ now: () => NOW, account: () => app });
  const read = () =>
    access.agentRead("acme/widgets", {
      method: "GET",
      path: "/repos/acme/widgets",
      headers: new Headers(),
      body: null,
    });
  const native = globalThis.fetch;
  const sent: unknown[] = [];
  globalThis.fetch = (async (input, init) => {
    sent.push([String(input), new Headers(init?.headers).get("authorization")]);
    return Response.json({ name: "widgets" });
  }) as typeof fetch;
  try {
    grant = (permissions) => ({ ...permissions, contents: "write" });
    expect(await read()).toEqual({
      state: "refused",
      message: "agent read token grants unexpected permissions",
    });
    expect(sent).toEqual([]);
    grant = (permissions) => permissions;
    expect(await read()).toMatchObject({ state: "ready", value: { status: 200 } });
  } finally {
    globalThis.fetch = native;
  }
  expect(sent).toEqual([["https://api.github.com/repos/acme/widgets", "Bearer synthetic-read"]]);
  const minted = {
    path: "/app/installations/7/access_tokens",
    body: { repositories: ["widgets"], permissions: AGENT_READ_PERMISSIONS },
  };
  expect(asked).toEqual([minted, minted]);
  expect(new Set(Object.values(AGENT_READ_PERMISSIONS))).toEqual(new Set(["read"]));
});
