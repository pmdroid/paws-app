import { expect, test } from "bun:test";
import { fakeXaiOAuth } from "../../../src/agent-auth/fake";
import type { AgentCredential } from "../../../src/plugins/api";
import { validateAgentProvider } from "../../../src/plugins/agent-provider";
import { RunnerPluginAgentTargetSchema } from "../../../src/runner-protocol/agents";
import { version } from "../package.json";
import { GROK_BUILD_CREDENTIAL_PATH, grokBuildCredential } from "./credential";
import plugin from "./index";
import pins from "./pins.json";
import { createGrokBuildProvider } from "./plugin";

const START = 1_800_000_000_000;

const decoded = (data: string) => JSON.parse(Buffer.from(data, "base64").toString());

function storedCredential(credential: AgentCredential) {
  const file = credential.files.find((entry) => entry.path === GROK_BUILD_CREDENTIAL_PATH);
  if (!file) throw new Error("no Grok Build credential file");
  return grokBuildCredential.parse(decoded(file.data));
}

test("a Grok Build device sign-in renews and hands the runner only a short access token", async () => {
  let time = START;
  const fake = fakeXaiOAuth(() => time);
  try {
    // Why: xAI may hand out a token that lives longer than the hour Paws accepts.
    fake.expiresIn(7200);
    const provider = createGrokBuildProvider(fake.issuer, () => time, undefined, fake.origin);
    const method = provider.signIns[0];
    const started = await method.start();
    expect(started).toEqual({
      deviceId: "device-secret",
      userCode: "GROK-CODE",
      verificationUri: "https://accounts.x.ai/device?user_code=GROK-CODE",
      intervalSeconds: 5,
      expiresAt: START + 600_000,
    });
    expect(fake.calls[0]).toMatchObject({
      path: "/oauth2/device/code",
      form: {
        client_id: "b1a00492-073a-47ea-816f-4c329264a828",
        scope:
          "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write workspaces:read workspaces:write",
      },
    });
    expect(await method.poll(started)).toEqual({ state: "pending" });
    fake.slowDown();
    time += 5000;
    expect(await method.poll(started)).toEqual({ state: "pending", intervalSeconds: 10 });
    fake.approve();
    time += 5000;
    const signedIn = await method.poll(started);
    if (signedIn.state !== "signed-in") throw new Error(signedIn.state);
    expect(fake.calls.at(-1)).toMatchObject({
      path: "/oauth2/token",
      form: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: "device-secret",
        client_id: "b1a00492-073a-47ea-816f-4c329264a828",
      },
    });
    const first = storedCredential(signedIn.credential);
    expect(first).toEqual({
      type: "oauth",
      methodID: "device",
      access: "xai-access-1",
      refresh: "xai-refresh-1",
      expires: time + 3_600_000,
      userId: "user-42",
      email: "grok@test.invalid",
    });
    expect(first.expires - time).toBe(3_600_000);

    const files = method.runnerFiles(signedIn.credential);
    expect(files.map(({ path }) => path)).toEqual([".paws/agent-credential.json"]);
    expect(decoded(files[0]!.data)).toEqual({
      agent: "grok-build",
      accessToken: "xai-access-1",
      expiresAt: signedIn.credential.expiresAt,
      fields: {},
    });
    expect(files.map(({ data }) => Buffer.from(data, "base64").toString()).join()).not.toContain(
      "xai-refresh-1",
    );

    time += 3_000_000;
    const refreshed = await method.refresh(signedIn.credential);
    expect(fake.calls.at(-1)).toMatchObject({
      path: "/oauth2/token",
      form: {
        grant_type: "refresh_token",
        refresh_token: "xai-refresh-1",
        client_id: "b1a00492-073a-47ea-816f-4c329264a828",
      },
    });
    expect(storedCredential(refreshed)).toMatchObject({
      access: "xai-access-2",
      refresh: "xai-refresh-2",
      expires: time + 3_600_000,
      userId: "user-42",
      email: "grok@test.invalid",
    });
  } finally {
    await fake.close();
  }
});

for (const outcome of ["deny", "expire"] as const)
  test(`a device code that the person ${outcome === "deny" ? "denies" : "lets expire"} signs no one in`, async () => {
    let time = START;
    const fake = fakeXaiOAuth(() => time);
    try {
      const provider = createGrokBuildProvider(fake.issuer, () => time);
      const method = provider.signIns[0];
      const started = await method.start();
      fake[outcome]();
      time += 5000;
      expect(await method.poll(started)).toEqual({
        state: outcome === "deny" ? "denied" : "expired",
      });
    } finally {
      await fake.close();
    }
  });

test("an API key is checked against xAI's models endpoint", async () => {
  const asked: string[] = [];
  let status = 200;
  const request = async (url: string, init?: RequestInit) => {
    asked.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
    return new Response(null, { status });
  };
  const provider = createGrokBuildProvider(undefined, () => START, request);
  const method = provider.signIns[1];
  expect(await method.check("xai-key")).toBe(true);
  status = 401;
  expect(await method.check("xai-key")).toBe(false);
  status = 403;
  expect(await method.check("xai-key")).toBe(false);
  status = 500;
  await expect(method.check("xai-key")).rejects.toThrow("xAI key check failed with status 500");
  expect(new Set(asked)).toEqual(new Set(["https://api.x.ai/v1/models Bearer xai-key"]));
});

test("usage reads the credits window from xAI billing until the access token expires", async () => {
  let time = START;
  const fake = fakeXaiOAuth(() => time);
  try {
    const provider = createGrokBuildProvider(fake.issuer, () => time, undefined, fake.origin);
    const method = provider.signIns[0];
    const started = await method.start();
    fake.approve();
    time += 5000;
    const signedIn = await method.poll(started);
    if (signedIn.state !== "signed-in") throw new Error(signedIn.state);
    expect(await provider.usage!(signedIn.credential)).toEqual({
      state: "ok",
      limits: [{ window: "Weekly", usedPercent: 37, resetsAt: Date.parse("2027-01-08T00:00:00Z") }],
    });
    expect(fake.calls.at(-1)).toMatchObject({
      path: "/v1/billing",
      query: "?format=credits",
      headers: {
        authorization: "Bearer xai-access-1",
        "x-xai-token-auth": "xai-grok-cli",
        "x-userid": "user-42",
        "x-grok-client-version": "paws",
      },
    });

    fake.usage(20, "USAGE_PERIOD_TYPE_MONTHLY");
    expect(await provider.usage!(signedIn.credential)).toEqual({
      state: "ok",
      limits: [
        { window: "Monthly", usedPercent: 20, resetsAt: Date.parse("2027-01-08T00:00:00Z") },
      ],
    });

    fake.usageStatus(401);
    expect(await provider.usage!(signedIn.credential)).toEqual({
      state: "unavailable",
      code: "token-expired",
      message: "Sign in again to see usage",
    });
    fake.usageStatus(500);
    expect(await provider.usage!(signedIn.credential)).toEqual({
      state: "unavailable",
      code: "vendor-error",
      message: "Usage unavailable (HTTP 500)",
    });

    fake.usageStatus(200);
    time += 3_600_000;
    const calls = fake.calls.length;
    expect(await provider.usage!(signedIn.credential)).toMatchObject({
      state: "unavailable",
      code: "token-expired",
    });
    expect(fake.calls).toHaveLength(calls);
  } finally {
    await fake.close();
  }
});

test("the package entry describes a Grok Build agent the runner can install", () => {
  const provider = plugin();
  expect(() => validateAgentProvider(provider)).not.toThrow();
  expect(provider.definition).toMatchObject({
    kind: "agent-provider",
    name: "grok-build",
    implementationVersion: version,
  });
  expect(provider.label).toBe("Grok Build");
  expect(provider.runnerIntegrationId).toBe("plugin");
  expect(provider.restoresSessions).toBe(true);
  expect(provider.defaultSignIn).toEqual({ subscription: "device", api_key: "api-key" });
  expect(provider.signIns.map(({ id }) => id)).toEqual(["device", "api-key"]);
  expect(provider.models?.().map(({ id }) => id)).toEqual([
    "grok-4.7",
    "grok-4.7-build-fast",
    "grok-4.6",
    "grok-4.5",
  ]);
  expect(provider.models?.().find(({ default: isDefault }) => isDefault)?.id).toBe("grok-4.7");
  expect(provider.models?.()[0]?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
  expect(provider.modelsDev).toEqual({ provider: "xai", prefix: "grok-" });
  expect(provider.program).toMatchObject({
    agent: "grok-build",
    version: pins.version,
    integrity: pins.packages.find(({ name }) => name === pins.adapter)!.integrity,
    nativeVersion: null,
    program: {
      package: "@xai-official/grok",
      command: "bin/grok",
      args: ["--no-auto-update", "agent", "stdio"],
      restoresSessions: true,
    },
  });
  const target = RunnerPluginAgentTargetSchema.parse(provider.program);
  expect(target.agent).toBe("grok-build");
  expect(target.program.package).toBe("@xai-official/grok");
});
