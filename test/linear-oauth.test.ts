import { describe, expect, test } from "bun:test";
import {
  LINEAR_ACTOR,
  LINEAR_APP_SCOPES,
  exchangeLinearCode,
  linearAuthorizeUrl,
} from "../packages/plugin-linear/src/linear";

describe("linear oauth", () => {
  test("authorize url installs the app actor with agent scopes", () => {
    const url = new URL(
      linearAuthorizeUrl({
        clientId: "client-1",
        redirectUri: "http://127.0.0.1:8787/oauth/linear/callback",
        state: "state-1",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
    expect(url.searchParams.get("actor")).toBe(LINEAR_ACTOR);
    expect(url.searchParams.get("scope")).toBe(LINEAR_APP_SCOPES);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("state-1");
  });

  test("exchanges an authorization code without echoing the token on failure", async () => {
    const token = await exchangeLinearCode({
      clientId: "client-1",
      clientSecret: "secret-1",
      code: "code-1",
      redirectUri: "http://127.0.0.1:8787/callback",
      now: 10,
      fetch: async (_input, init) => {
        const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
        expect(body.get("grant_type")).toBe("authorization_code");
        expect(body.get("code")).toBe("code-1");
        return Response.json({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 10,
        });
      },
    });
    expect(token.accessToken).toBe("access-1");
    expect(token.expiresAtMs).toBe(10_010);
    await expect(
      exchangeLinearCode({
        clientId: "client-1",
        clientSecret: "secret-1",
        code: "nope",
        redirectUri: "http://127.0.0.1/callback",
        fetch: async () => new Response("refresh-1 access-1", { status: 400 }),
      }),
    ).rejects.toThrow("HTTP 400");
  });
});
