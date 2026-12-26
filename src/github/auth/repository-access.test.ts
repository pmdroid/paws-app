import { expect, test } from "bun:test";
import { isTransient, retryAfterMs, type HostAnswer } from "../../core";
import { readyValue } from "../../git";
import {
  GitHubHttpError,
  GitHubNetworkError,
  GitHubTokenError,
  isGitHubWorkspaceFault,
} from "../index";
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
