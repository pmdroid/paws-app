export function fakeCodexOAuth(now: () => number) {
  const calls: string[] = [];
  let state = "pending";
  let failRefresh = false;
  let refreshToken = "refresh-secret";
  let generation = 0;
  function jwt(body: object) {
    return "header." + Buffer.from(JSON.stringify(body)).toString("base64url") + ".signature";
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push(path);
      if (path.endsWith("/usercode"))
        return Response.json({
          device_auth_id: "device-secret",
          user_code: "USER-CODE",
          interval: "5",
        });
      if (path.endsWith("/deviceauth/token")) {
        if (state === "pending") return new Response(null, { status: 403 });
        if (state !== "approved") return Response.json({ error: state }, { status: 400 });
        return Response.json({ authorization_code: "code", code_verifier: "verifier" });
      }
      const body = await request.text();
      if (body.includes("refresh_token") && JSON.parse(body).refresh_token !== refreshToken)
        return new Response(null, { status: 401 });
      if (body.includes("refresh_token") && failRefresh) return new Response(null, { status: 401 });
      refreshToken = "refresh-secret-" + ++generation;
      return Response.json({
        id_token: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } }),
        access_token: jwt({ exp: Math.floor(now() / 1000) + 3600 }),
        refresh_token: refreshToken,
      });
    },
  });
  return {
    calls,
    issuer: server.url.origin,
    approve: () => (state = "approved"),
    deny: () => (state = "access_denied"),
    expire: () => (state = "expired_token"),
    failRefresh: (value = true) => (failRefresh = value),
    close: () => server.stop(true),
  };
}
export function fakeOpencodeConsole(initialRefresh = "") {
  const calls: { path: string; body: Record<string, unknown>; authorization: string | null }[] = [];
  const polls = ["authorization_pending", "slow_down"];
  let final = "approved";
  let generation = 0;
  let refreshToken = initialRefresh;
  let orgId: string | undefined;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const authorization = request.headers.get("authorization");
      const body =
        request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
      calls.push({ path, body, authorization });
      if (path === "/console/auth/device/code")
        return Response.json({
          device_code: "device-secret",
          user_code: "XBDM-QQNL",
          verification_uri_complete: "/console/device?user_code=XBDM-QQNL&client_id=opencode-cli",
          expires_in: 600,
          interval: 5,
        });
      if (
        path.startsWith("/console/api/") &&
        authorization !== "Bearer access-secret-" + generation
      )
        return new Response(null, { status: 401 });
      if (path === "/console/api/user")
        return Response.json({ id: "user-1", email: "person@test.invalid" });
      if (path === "/console/api/orgs")
        return Response.json([
          { id: "org-c", name: "Zeta" },
          { id: "org-b", name: "Beta" },
          { id: "org-a", name: "Beta" },
        ]);
      if (body.grant_type === "refresh_token" && body.refresh_token !== refreshToken)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      if (body.grant_type !== "refresh_token") {
        const state = polls.shift() ?? final;
        if (state !== "approved") return Response.json({ error: state }, { status: 400 });
      }
      refreshToken = "refresh-secret-" + ++generation;
      return Response.json({
        access_token: "access-secret-" + generation,
        refresh_token: refreshToken,
        expires_in: 3600,
        ...(orgId ? { org_id: orgId } : {}),
      });
    },
  });
  return {
    calls,
    server: server.url.origin + "/console",
    deny: () => ((polls.length = 0), (final = "access_denied")),
    expire: () => ((polls.length = 0), (final = "expired_token")),
    org: (id: string | undefined) => (orgId = id),
    revoke: () => (refreshToken = "revoked"),
    close: () => server.stop(true),
  };
}
export function fakeXaiOAuth(now: () => number) {
  const calls: {
    path: string;
    query: string;
    form: Record<string, string>;
    headers: Record<string, string>;
  }[] = [];
  let state = "authorization_pending";
  let generation = 0;
  let refreshToken = "";
  let expiresIn = 3600;
  let usagePercent = 37;
  let periodType = "USAGE_PERIOD_TYPE_WEEKLY";
  let usageStatus = 200;
  function jwt(body: object) {
    return "header." + Buffer.from(JSON.stringify(body)).toString("base64url") + ".signature";
  }
  function issue() {
    refreshToken = "xai-refresh-" + ++generation;
    return Response.json({
      access_token: "xai-access-" + generation,
      refresh_token: refreshToken,
      expires_in: expiresIn,
      id_token: jwt({ sub: "user-42", email: "grok@test.invalid", iat: now() }),
    });
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const form =
        request.method === "POST"
          ? Object.fromEntries(new URLSearchParams(await request.text()))
          : {};
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => (headers[key.toLowerCase()] = value));
      calls.push({ path: url.pathname, query: url.search, form, headers });
      if (url.pathname === "/oauth2/device/code")
        return Response.json({
          device_code: "device-secret",
          user_code: "GROK-CODE",
          verification_uri: "https://accounts.x.ai/device",
          verification_uri_complete: "https://accounts.x.ai/device?user_code=GROK-CODE",
          expires_in: 600,
          interval: 5,
        });
      if (url.pathname === "/oauth2/token") {
        if (form.grant_type === "refresh_token")
          return form.refresh_token === refreshToken
            ? issue()
            : Response.json({ error: "invalid_grant" }, { status: 400 });
        return state === "approved" ? issue() : Response.json({ error: state }, { status: 400 });
      }
      if (url.pathname === "/v1/billing") {
        if (usageStatus !== 200) return new Response(null, { status: usageStatus });
        if (headers.authorization !== "Bearer xai-access-" + generation)
          return new Response(null, { status: 401 });
        return Response.json({
          config: {
            credit_usage_percent: usagePercent,
            current_period: {
              period_type: periodType,
              start: "2027-01-01T00:00:00Z",
              end: "2027-01-08T00:00:00Z",
            },
          },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  return {
    calls,
    issuer: server.url.origin,
    origin: server.url.origin,
    approve: () => (state = "approved"),
    slowDown: () => (state = "slow_down"),
    deny: () => (state = "access_denied"),
    expire: () => (state = "expired_token"),
    expiresIn: (seconds: number) => (expiresIn = seconds),
    usage: (percent: number, period = "USAGE_PERIOD_TYPE_WEEKLY") => {
      usagePercent = percent;
      periodType = period;
    },
    usageStatus: (status: number) => (usageStatus = status),
    close: () => server.stop(true),
  };
}
export function fakeGoogleOAuth(now: () => number) {
  const calls: { path: string; form: Record<string, string>; dpop: string | null }[] = [];
  const quota = "https://www.googleapis.com/auth/generative-language.peruserquota";
  const options = { nonce: "", scope: `openid email profile ${quota}`, refresh: true, revoked: "" };
  let refreshToken = "";
  let generation = 0;
  const jwt = (body: object) =>
    "header." + Buffer.from(JSON.stringify(body)).toString("base64url") + ".signature";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const form = Object.fromEntries(new URLSearchParams(await request.text()));
      calls.push({ path, form, dpop: request.headers.get("dpop") });
      if (path === "/revoke") return new Response(null, { status: 200 });
      if (form.grant_type === "refresh_token" && form.refresh_token !== refreshToken)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      refreshToken = options.refresh ? "google-refresh-" + ++generation : refreshToken;
      return Response.json(
        {
          access_token: "google-access-" + generation,
          ...(options.refresh ? { refresh_token: refreshToken } : {}),
          expires_in: 3600,
          scope: options.scope,
          id_token: jwt({
            iss: "https://accounts.google.com",
            aud: "680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com",
            exp: Math.floor(now() / 1000) + 3600,
            nonce: options.nonce,
            email: "plan@test.invalid",
            sub: "google-sub",
          }),
        },
        { headers: { "dpop-nonce": "nonce-" + generation } },
      );
    },
  });
  return {
    calls,
    options,
    endpoints: {
      authorize: "https://accounts.google.com/o/oauth2/v2/auth",
      token: server.url.origin + "/token",
      revoke: server.url.origin + "/revoke",
    },
    revokeRefresh: () => (refreshToken = "revoked"),
    close: () => server.stop(true),
  };
}
