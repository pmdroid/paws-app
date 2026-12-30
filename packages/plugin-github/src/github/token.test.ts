import { deadlineClock } from "../../../../test/deadline-clock";
import { GitHubTokenError } from "../host-fault";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { signAppJwt } from "./jwt";
import { createFetchGitHubClient } from "./client";
import { assertScopedToken, mintInstallationToken } from "./token";
import {
  ACTIONS_RERUN_PERMISSIONS,
  AGENT_READ_PERMISSIONS,
  INSTALLATION_PERMISSIONS,
  type GitHubClient,
} from "./types";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const PRIVATE_KEY = privateKey as string;

function tokenBody(token: string, overrides: Record<string, unknown> = {}) {
  return {
    token,
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    repository_selection: "selected",
    repositories: [{ name: "paws-demo", full_name: "pmdroid/paws-demo" }],
    permissions: { ...INSTALLATION_PERMISSIONS, metadata: "read" },
    ...overrides,
  };
}

describe("GitHub App tokens", () => {
  test("signs a short-lived RS256 JWT for the app id", () => {
    const now = new Date("2026-10-09T12:00:00.000Z");
    const jwt = signAppJwt("12345", PRIVATE_KEY, now);
    const [header, payload, signature] = jwt.split(".");
    expect(header).toBeDefined();
    expect(payload).toBeDefined();
    expect(signature).toBeDefined();
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${payload}`);
    verifier.end();
    expect(verifier.verify(publicKey as string, signature ?? "", "base64url")).toBe(true);
    const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString()) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(claims.iss).toBe("12345");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(claims.exp).toBeLessThanOrEqual(Math.floor(now.getTime() / 1000) + 600);
  });

  test("the agent read token holds read permissions only", () => {
    const values = Object.values(AGENT_READ_PERMISSIONS) as string[];
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter((value) => value === "write" || value === "admin")).toEqual([]);
    expect(new Set(values)).toEqual(new Set(["read"]));
  });

  test("an agent read token asks for the read set on the item's repository and nothing more", async () => {
    const seen: Array<{ body: { repositories: unknown; permissions: unknown } }> = [];
    const client: GitHubClient = {
      async request(req) {
        seen.push(req as (typeof seen)[number]);
        return {
          status: 201,
          body: tokenBody("ghs_agentread", { permissions: AGENT_READ_PERMISSIONS }),
        };
      },
    };
    const minted = await mintInstallationToken({
      client,
      appId: "99",
      installationId: "7",
      privateKeyPem: PRIVATE_KEY,
      owner: "pmdroid",
      repo: "paws-demo",
      access: "agent_read",
    });
    expect(minted.token).toBe("ghs_agentread");
    expect(seen.map((request) => request.body)).toEqual([
      { repositories: ["paws-demo"], permissions: AGENT_READ_PERMISSIONS },
    ]);
    const now = new Date();
    for (const permissions of [
      { ...AGENT_READ_PERMISSIONS, contents: "write" },
      { ...AGENT_READ_PERMISSIONS, workflows: "write" },
      { metadata: "read" },
    ])
      expect(() =>
        assertScopedToken(
          tokenBody("ghs_agentread", { permissions }),
          "pmdroid",
          "paws-demo",
          now,
          "agent_read",
        ),
      ).toThrow("agent read token grants unexpected permissions");
    expect(() =>
      assertScopedToken(
        tokenBody("ghs_wide", { permissions: { ...INSTALLATION_PERMISSIONS, actions: "write" } }),
        "pmdroid",
        "paws-demo",
        now,
      ),
    ).toThrow("actions permission must be read");
  });

  test("the CI re-run token holds only Actions write, contents read and metadata read", () => {
    const now = new Date();
    expect(
      assertScopedToken(
        tokenBody("ghs_rerun", { permissions: ACTIONS_RERUN_PERMISSIONS }),
        "pmdroid",
        "paws-demo",
        now,
        "actions_write",
      ).token,
    ).toBe("ghs_rerun");
    for (const permissions of [
      { ...ACTIONS_RERUN_PERMISSIONS, actions: "read" },
      { ...ACTIONS_RERUN_PERMISSIONS, contents: "write" },
    ])
      expect(() =>
        assertScopedToken(
          tokenBody("ghs_rerun", { permissions }),
          "pmdroid",
          "paws-demo",
          now,
          "actions_write",
        ),
      ).toThrow("Actions token grants unexpected permissions");
  });

  test("requests one repository and refuses a token that is too wide or too long-lived", async () => {
    const seen: unknown[] = [];
    const client: GitHubClient = {
      async request(req) {
        seen.push(req);
        return { status: 201, body: tokenBody("ghs_scoped") };
      },
    };
    const minted = await mintInstallationToken({
      client,
      appId: "99",
      installationId: "7",
      privateKeyPem: PRIVATE_KEY,
      owner: "pmdroid",
      repo: "paws-demo",
      now: new Date(),
    });
    expect(minted.token).toBe("ghs_scoped");
    const request = seen[0] as {
      body: { repositories: string[]; permissions: unknown };
      path: string;
    };
    expect(request.path).toBe("/app/installations/7/access_tokens");
    expect(request.body.repositories).toEqual(["paws-demo"]);
    expect(request.body.permissions).toEqual({
      ...INSTALLATION_PERMISSIONS,
      actions: "read",
      workflows: "write",
      statuses: "read",
    });

    const now = new Date("2026-10-09T12:00:00.000Z");
    expect(
      assertScopedToken(
        tokenBody("ghs_ok", { expires_at: "2026-10-09T13:00:00.000Z" }),
        "pmdroid",
        "paws-demo",
        now,
      ).token,
    ).toBe("ghs_ok");
    expect(() =>
      assertScopedToken(
        tokenBody("ghs_long", { expires_at: "2026-10-09T14:00:01.000Z" }),
        "pmdroid",
        "paws-demo",
        now,
      ),
    ).toThrow(GitHubTokenError);
    expect(() =>
      assertScopedToken(
        tokenBody("ghs_two", {
          expires_at: "2026-10-09T13:00:00.000Z",
          repositories: [
            { name: "paws-demo", full_name: "pmdroid/paws-demo" },
            { name: "other", full_name: "pmdroid/other" },
          ],
        }),
        "pmdroid",
        "paws-demo",
        now,
      ),
    ).toThrow(/exactly one repository/);
    expect(() =>
      assertScopedToken(
        tokenBody("ghs_all", {
          expires_at: "2026-10-09T13:00:00.000Z",
          repository_selection: "all",
        }),
        "pmdroid",
        "paws-demo",
        now,
      ),
    ).toThrow(/selected/);
  });

  test("an installation without commit statuses still gets workflows, and the next token asks only for what it has", async () => {
    const asked: Record<string, string>[] = [];
    const client: GitHubClient = {
      async request(req) {
        const permissions = (req.body as { permissions: Record<string, string> }).permissions;
        asked.push(permissions);
        if (permissions.statuses) return { status: 422, body: { message: "not granted" } };
        return {
          status: 201,
          body: tokenBody("ghs_scoped", { permissions: { ...permissions, metadata: "read" } }),
        };
      },
    };
    const mint = () =>
      mintInstallationToken({
        client,
        appId: "99",
        installationId: "8",
        privateKeyPem: PRIVATE_KEY,
        owner: "pmdroid",
        repo: "paws-demo",
        now: new Date(),
      });
    expect((await mint()).token).toBe("ghs_scoped");
    const withoutStatuses = { ...INSTALLATION_PERMISSIONS, actions: "read", workflows: "write" };
    expect(asked.at(-1)).toEqual(withoutStatuses);
    const before = asked.length;
    await mint();
    expect(asked.slice(before)).toEqual([withoutStatuses]);
  });

  test("commit statuses are accepted only as read", () => {
    const now = new Date("2026-10-09T12:00:00.000Z");
    const body = (statuses: string) =>
      tokenBody("ghs_statuses", {
        expires_at: "2026-10-09T13:00:00.000Z",
        permissions: { ...INSTALLATION_PERMISSIONS, metadata: "read", statuses },
      });
    expect(assertScopedToken(body("read"), "pmdroid", "paws-demo", now).token).toBe("ghs_statuses");
    expect(() => assertScopedToken(body("write"), "pmdroid", "paws-demo", now)).toThrow(
      GitHubTokenError,
    );
  });

  test("Actions is accepted on a write token only as read", () => {
    const now = new Date("2026-10-09T12:00:00.000Z");
    const body = (actions: string) =>
      tokenBody("ghs_actions", {
        expires_at: "2026-10-09T13:00:00.000Z",
        repositories: [{ name: "widgets", full_name: "acme/widgets" }],
        permissions: { ...INSTALLATION_PERMISSIONS, metadata: "read", actions },
      });
    expect(assertScopedToken(body("read"), "acme", "widgets", now).token).toBe("ghs_actions");
    expect(() => assertScopedToken(body("write"), "acme", "widgets", now)).toThrow(
      "actions permission must be read",
    );
  });

  test("a repository named in another case is the same repository, and another one is refused", () => {
    const body = (repository: { name: string; full_name: string }) =>
      tokenBody("ghs_case", { repositories: [repository] });
    const scoped = assertScopedToken(
      body({ name: "Monorepo", full_name: "ArcadeAI/Monorepo" }),
      "arcadeai",
      "monorepo",
      new Date(),
    );
    expect(scoped.token).toBe("ghs_case");
    expect(() =>
      assertScopedToken(
        body({ name: "other", full_name: "ArcadeAI/other" }),
        "arcadeai",
        "monorepo",
        new Date(),
      ),
    ).toThrow(/does not match/);
  });

  test("the fetch client uses the injected fetch and does not require the network", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("real fetch");
    }) as unknown as typeof fetch;
    try {
      const calls: Array<{ url: string; authorization: string }> = [];
      const client = createFetchGitHubClient(async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(url), authorization: headers.get("authorization") ?? "" });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      const response = await client.request({
        method: "GET",
        path: "/repos/pmdroid/paws-demo",
        token: "ghs_header",
      });
      expect(response.status).toBe(200);
      expect(calls).toEqual([
        {
          url: "https://api.github.com/repos/pmdroid/paws-demo",
          authorization: "Bearer ghs_header",
        },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

test.each([true, false])(
  "token minting respects a caller's cancellation and its deadline (cancel=%s)",
  async (cancel) => {
    const timer = deadlineClock(60_000);
    const controller = new AbortController();
    const client = createFetchGitHubClient(
      async (_, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const input = {
      client,
      appId: "123",
      installationId: "123",
      privateKeyPem: PRIVATE_KEY,
      owner: "pmdroid",
      repo: "paws-demo",
      signal: controller.signal,
    };
    const pending = mintInstallationToken(input);
    expect(timer.pending()).toBeGreaterThan(0);
    if (cancel) controller.abort(new Error("stopped"));
    else timer.advance(60_000);
    await expect(pending).rejects.toThrow(cancel ? "stopped" : "Timed out");
  },
);
