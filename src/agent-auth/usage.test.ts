import {
  createClaudeProvider,
  createCodexProvider,
  createOpencodeProvider,
} from "../../test/plugin-sources";
import { expect, test } from "bun:test";
import { type AgentCredentialFile, type AgentProvider, type AgentUsageResult } from "../plugins";

const reader =
  (provider: AgentProvider) =>
  (credential: string): Promise<AgentUsageResult> =>
    provider.usage!({
      files: JSON.parse(credential) as AgentCredentialFile[],
      expiresAt: 0,
    });
type Limits = Extract<AgentUsageResult, { state: "ok" }>["limits"];
const ok = (limits: Limits): AgentUsageResult => ({ state: "ok", limits });
const expired: AgentUsageResult = {
  state: "unavailable",
  code: "token-expired",
  message: "Sign in again to see usage",
};
for (const format of ["claude", "codex"])
  test(`${format} reads provider windows without refreshing credentials`, async () => {
    const agent = format === "claude-oauth" ? "claude" : format;
    let status = 200;
    let calls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        calls++;
        expect(new URL(request.url).pathname).toBe(
          agent === "codex" ? "/wham/usage" : "/api/oauth/usage",
        );
        expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
        if (agent === "codex") expect(request.headers.get("ChatGPT-Account-Id")).toBe("account");
        else expect(request.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
        return Response.json(
          agent === "codex"
            ? {
                rate_limit: {
                  primary_window: {
                    used_percent: 45,
                    limit_window_seconds: 18000,
                    reset_at: 2000000000,
                  },
                  secondary_window: {
                    used_percent: 100,
                    limit_window_seconds: 604800,
                    reset_at: 2000100000,
                  },
                },
              }
            : {
                five_hour: { utilization: 45, resets_at: new Date(2000000000000).toISOString() },
                seven_day: { utilization: 100, resets_at: new Date(2000100000000).toISOString() },
              },
          { status },
        );
      },
    });
    let time = 1800000000000;
    const token =
      agent === "codex"
        ? "header." +
          Buffer.from(JSON.stringify({ exp: 1900000000 })).toString("base64url") +
          ".sig"
        : "sk-ant-oat01-test-token";
    const credential = JSON.stringify([
      {
        path:
          agent === "codex"
            ? ".codex/auth.json"
            : format === "claude-oauth"
              ? ".claude/paws-oauth.json"
              : ".claude/.credentials.json",
        data: Buffer.from(
          JSON.stringify(
            agent === "codex"
              ? { tokens: { access_token: token, account_id: "account" } }
              : format === "claude-oauth"
                ? { kind: "oauth_token", token, createdAt: time, expiresAt: 1900000000000 }
                : { claudeAiOauth: { accessToken: token, expiresAt: 1900000000000 } },
          ),
        ).toString("base64"),
      },
    ]);
    try {
      const read = reader(
        agent === "codex"
          ? createCodexProvider(undefined, () => time, undefined, server.url.origin)
          : createClaudeProvider(() => time, undefined, undefined, server.url.origin),
      );
      expect(await read(credential)).toEqual(
        ok([
          { window: "5-hour", usedPercent: 45, resetsAt: 2000000000000 },
          { window: "Weekly", usedPercent: 100, resetsAt: 2000100000000 },
        ]),
      );
      for (const refused of [403, 429]) {
        status = refused;
        expect(await read(credential)).toEqual({
          state: "unavailable",
          code: refused === 403 ? "no-access" : "vendor-error",
          message: `Usage unavailable (HTTP ${refused})`,
        });
      }
      status = 401;
      expect(await read(credential)).toEqual({
        state: "sign-in-refused",
        retryAfterMs: agent === "codex" ? 300_000 : null,
      });
      time = 1900000000000;
      expect(await read(credential)).toEqual(expired);
      expect(calls).toBe(4);
    } finally {
      await server.stop(true);
    }
  });

test("a setup token reads its limits from the rate-limit headers of a one-token message", async () => {
  let seen: { path: string; headers: Headers; body: Record<string, unknown> } | undefined;
  let status = 200;
  let headers = true;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen = {
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: (await request.json()) as Record<string, unknown>,
      };
      return Response.json(
        {},
        {
          status,
          headers: headers
            ? {
                "anthropic-ratelimit-unified-5h-utilization": "0.42",
                "anthropic-ratelimit-unified-5h-reset": "2000000000",
                "anthropic-ratelimit-unified-7d-utilization": "1",
                "anthropic-ratelimit-unified-7d-reset": "2000100000",
              }
            : {},
        },
      );
    },
  });
  try {
    const read = reader(
      createClaudeProvider(() => 1800000000000, undefined, undefined, server.url.origin),
    );
    const credential = JSON.stringify([
      {
        path: ".claude/paws-oauth.json",
        data: Buffer.from(
          JSON.stringify({
            kind: "oauth_token",
            token: "sk-ant-oat01-test-token",
            createdAt: 1700000000000,
            expiresAt: 1900000000000,
          }),
        ).toString("base64"),
      },
    ]);
    const limits = [
      { window: "5-hour", usedPercent: 42, resetsAt: 2000000000000 },
      { window: "Weekly", usedPercent: 100, resetsAt: 2000100000000 },
    ];
    expect(await read(credential)).toEqual(ok(limits));
    expect(seen?.path).toBe("/v1/messages");
    expect(seen?.headers.get("authorization")).toBe("Bearer sk-ant-oat01-test-token");
    expect(seen?.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
    expect(seen?.body.max_tokens).toBe(1);
    status = 429;
    expect(await read(credential)).toEqual(ok(limits));
    status = 401;
    expect(await read(credential)).toEqual({ state: "sign-in-refused", retryAfterMs: null });
    headers = false;
    for (const [answer, code, message] of [
      [200, "no-access", "Usage not available for this sign-in"],
      [429, "vendor-error", "Usage unavailable (HTTP 429)"],
    ] as const) {
      status = answer;
      expect(await read(credential)).toEqual({ state: "unavailable", code, message });
    }
  } finally {
    await server.stop(true);
  }
});

type Seen = { url: URL; headers: Record<string, string> };
function serve(routes: Record<string, () => Response>, seen: Seen[]) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push({ url: new URL(request.url), headers: request.headers.toJSON() });
      const route = routes[new URL(request.url).pathname];
      return route ? route() : new Response(null, { status: 404 });
    },
  });
}
const file = (path: string, value: unknown) =>
  JSON.stringify([{ path, data: Buffer.from(JSON.stringify(value)).toString("base64") }]);

test("opencode reads Go windows, falls back to budgets and saves nothing without either", async () => {
  const seen: Seen[] = [];
  let go = 200;
  let budgets = 200;
  const server = serve(
    {
      "/zen/go/v1/usage": () =>
        Response.json(
          {
            usage: {
              rolling: { status: "rate-limited", percent: 64, resetsAt: "2027-01-01T05:00:00Z" },
              weekly: { status: "ok", percent: 40, resetsAt: "2027-01-04T00:00:00Z" },
              monthly: { status: "ok", percent: 12, resetsAt: "2027-02-01T00:00:00Z" },
            },
          },
          { status: go },
        ),
      "/console/api/policies/current-budgets": () =>
        Response.json(
          [
            { limitDollars: 50, spentDollars: 20, resetsAt: "2027-02-01T00:00:00Z" },
            { limitDollars: 10, spentDollars: 15, resetsAt: null },
          ],
          { status: budgets },
        ),
    },
    seen,
  );
  const credential = file(".paws/opencode-credential.json", {
    type: "oauth",
    access: "oc-access",
    refresh: "oc-refresh",
    expires: 1900000000000,
    metadata: { orgID: "org-1" },
  });
  try {
    const read = reader(
      createOpencodeProvider(
        undefined,
        () => 1800000000000,
        undefined,
        undefined,
        server.url.origin,
      ),
    );
    expect(await read(credential)).toEqual(
      ok([
        { window: "5-hour", usedPercent: 100, resetsAt: Date.parse("2027-01-01T05:00:00Z") },
        { window: "Weekly", usedPercent: 40, resetsAt: Date.parse("2027-01-04T00:00:00Z") },
        { window: "Monthly", usedPercent: 12, resetsAt: Date.parse("2027-02-01T00:00:00Z") },
      ]),
    );
    expect(seen[0]!.headers["authorization"]).toBe("Bearer oc-access");
    expect(seen[0]!.headers["x-opencode-org-id"]).toBe("org-1");
    go = 403;
    expect(await read(credential)).toEqual(
      ok([
        { window: "Monthly budget", usedPercent: 40, resetsAt: Date.parse("2027-02-01T00:00:00Z") },
        { window: "Monthly budget", usedPercent: 100, resetsAt: null },
      ]),
    );
    budgets = 403;
    expect(await read(credential)).toEqual(ok([]));
    budgets = 401;
    expect(await read(credential)).toEqual(expired);
    go = 401;
    expect(await read(credential)).toEqual(expired);
    go = 502;
    expect(await read(credential)).toMatchObject({
      state: "unavailable",
      message: "Usage unavailable (HTTP 502)",
    });
  } finally {
    await server.stop(true);
  }
});
