import {
  PLUGIN_API_VERSION,
  defineApiKeySignIn,
  type AgentApiKeySignIn,
  type AgentCredential,
  type AgentDeviceSignIn,
  type AgentProvider,
} from "../../../src/plugins/api";
import { z } from "zod";
import {
  GROK_BUILD_CREDENTIAL_PATH,
  grokBuildCredential,
  type StoredGrokBuildCredential,
} from "./credential";
import { grokBuildUsage } from "./usage";

const ISSUER = "https://auth.x.ai";
const CLIENT = "b1a00492-073a-47ea-816f-4c329264a828";
const SCOPES =
  "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write workspaces:read workspaces:write";
/* Invariant: Paws refuses runner access that lasts over an hour. */
const ACCESS_TOKEN_MAX_MS = 3_600_000;
/* Why: The runner gets the access token in this file, like every plugin agent's sign-in. */
const RUNNER_ACCESS_FILE = ".paws/agent-credential.json";

const MODELS = ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"];
const EFFORTS = ["low", "medium", "high", "xhigh"];

const tokenShape = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().positive().default(3600),
  id_token: z.string().optional(),
});
const devicePrompt = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url(),
  verification_uri_complete: z.url().optional(),
  expires_in: z.coerce.number().positive(),
  interval: z.coerce.number().int().min(1).max(900).optional(),
});

function claims(token = "") {
  const value = z
    .object({ sub: z.string().min(1).optional(), email: z.string().min(1).optional() })
    .safeParse(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString() || "{}"));
  return value.success ? value.data : {};
}

export function createGrokBuildProvider(
  issuer = ISSUER,
  now = Date.now,
  request?: (url: string, init?: RequestInit) => Promise<Response>,
  usageOrigin?: string,
): AgentProvider & { signIns: readonly [AgentDeviceSignIn, AgentApiKeySignIn] } {
  async function post(path: string, body: Record<string, string>) {
    return fetch(issuer + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    });
  }
  async function tokens(
    response: Response,
    previous?: StoredGrokBuildCredential,
  ): Promise<StoredGrokBuildCredential> {
    if (!response.ok) throw new Error("Grok Build token request failed");
    const value = tokenShape.parse(await response.json());
    const identity = claims(value.id_token);
    return {
      type: "oauth",
      methodID: "device",
      access: value.access_token,
      refresh: value.refresh_token ?? previous?.refresh ?? null,
      expires: now() + Math.min(value.expires_in * 1000, ACCESS_TOKEN_MAX_MS),
      userId: identity.sub ?? previous?.userId ?? null,
      email: identity.email ?? previous?.email ?? null,
    };
  }
  function readTokens(credential: AgentCredential): StoredGrokBuildCredential {
    const file = credential.files.find((entry) => entry.path === GROK_BUILD_CREDENTIAL_PATH);
    if (!file) throw new Error("Grok Build credential unavailable");
    return grokBuildCredential.parse(JSON.parse(Buffer.from(file.data, "base64").toString()));
  }
  function credentialOf(value: StoredGrokBuildCredential): AgentCredential {
    return {
      expiresAt: value.expires,
      files: [
        {
          path: GROK_BUILD_CREDENTIAL_PATH,
          data: Buffer.from(JSON.stringify(value)).toString("base64"),
        },
      ],
    };
  }
  const signIn: AgentDeviceSignIn = {
    kind: "device",
    id: "device",
    billing: "subscription",
    runnerFiles(saved) {
      const value = readTokens(saved);
      const expiresAt =
        saved.expiresAt > 0 ? Math.min(saved.expiresAt, value.expires) : value.expires;
      return [
        {
          path: RUNNER_ACCESS_FILE,
          data: Buffer.from(
            JSON.stringify({
              agent: "grok-build",
              accessToken: value.access,
              expiresAt,
              fields: {},
            }),
          ).toString("base64"),
        },
      ];
    },
    async start() {
      const response = await post("/oauth2/device/code", {
        client_id: CLIENT,
        scope: SCOPES,
      });
      if (!response.ok) throw new Error("Grok Build device request failed");
      const value = devicePrompt.parse(await response.json());
      return {
        deviceId: value.device_code,
        userCode: value.user_code,
        verificationUri: value.verification_uri_complete ?? value.verification_uri,
        intervalSeconds: value.interval ?? 5,
        expiresAt: now() + value.expires_in * 1000,
      };
    },
    async poll(device) {
      if (device.expiresAt <= now()) return { state: "expired" };
      const response = await post("/oauth2/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.deviceId,
        client_id: CLIENT,
      });
      if (!response.ok) {
        const error = z
          .object({ error: z.string() })
          .safeParse(await response.json().catch(() => null));
        const code = error.success ? error.data.error : "";
        if (code === "authorization_pending") return { state: "pending" };
        if (code === "slow_down")
          return {
            state: "pending",
            intervalSeconds: Math.min(device.intervalSeconds + 5, 900),
          };
        if (code === "access_denied") return { state: "denied" };
        if (code === "expired_token") return { state: "expired" };
        throw new Error("Grok Build device poll failed");
      }
      return { state: "signed-in", credential: credentialOf(await tokens(response)) };
    },
    async refresh(saved) {
      const previous = readTokens(saved);
      if (!previous.refresh) throw new Error("Grok Build account has no refresh token");
      return credentialOf(
        await tokens(
          await post("/oauth2/token", {
            grant_type: "refresh_token",
            refresh_token: previous.refresh,
            client_id: CLIENT,
          }),
          previous,
        ),
      );
    },
  };
  return {
    definition: {
      kind: "agent-provider",
      name: "grok-build",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs: [],
    },
    label: "Grok Build",
    runnerIntegrationId: "grok-build",
    restoresSessions: true,
    usage: (saved) => grokBuildUsage(saved, now, usageOrigin),
    models: () =>
      MODELS.map((id) => ({
        id,
        label: id,
        efforts: EFFORTS,
        fast: false,
        ...(id === "grok-4.7" && { default: true }),
      })),
    modelsDev: { provider: "xai", prefix: "grok-" },
    signIns: [
      signIn,
      defineApiKeySignIn(
        "xAI",
        "https://api.x.ai/v1/models",
        (key) => ({ Authorization: `Bearer ${key}` }),
        request,
      ),
    ],
    defaultSignIn: { subscription: "device", api_key: "api-key" },
  };
}
