import {
  PLUGIN_API_VERSION,
  defineApiKeySignIn,
  type AgentApiKeySignIn,
  type AgentProvider,
  type AgentDeviceSignIn,
  type AgentBrowserSignIn,
  type AgentCredential,
} from "../../../src/plugins/api";
import { z } from "zod";
import { opencodeUsage } from "./usage";
import { GOOGLE_AI_PLAN_SETTING, googlePlan, createGoogleAiPlanProvider } from "./google-ai-plan";
import { OPENCODE_CREDENTIAL_FILE as PATH } from "./sign-in-files";

const metadata = z.object({
  server: z.string(),
  accountID: z.string(),
  email: z.string(),
  orgID: z.string().optional(),
  orgName: z.string().optional(),
});
export type OpencodeTokens = {
  access: string;
  refresh: string;
  expiresAt: number;
  metadata: z.infer<typeof metadata>;
};
const CLIENT = "opencode-cli";
const granted = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().finite().positive(),
  org_id: z.string().min(1).nullish(),
});
const refusal = z.object({ error: z.literal("invalid_grant") });
const stored = z.object({
  type: z.literal("oauth"),
  access: z.string(),
  refresh: z.string(),
  metadata,
});
export function createOpencodeProvider(
  server = "https://opencode.ai/console",
  now = Date.now,
  request?: (url: string, init?: RequestInit) => Promise<Response>,
  google = createGoogleAiPlanProvider({}, now),
  usageOrigin?: string,
): AgentProvider & {
  signIns: readonly [AgentDeviceSignIn, AgentBrowserSignIn, AgentApiKeySignIn];
} {
  async function post(path: string, body: Record<string, string | boolean>) {
    return fetch(`${server}/${path}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  }
  async function get(path: string, access: string) {
    const response = await fetch(`${server}/${path}`, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { accept: "application/json", authorization: `Bearer ${access}` },
    });
    if (!response.ok) throw new Error("OpenCode account lookup failed");
    return response.json();
  }
  async function signedIn(value: z.infer<typeof granted>): Promise<OpencodeTokens> {
    const user = z
      .object({ id: z.string().min(1), email: z.string() })
      .parse(await get("api/user", value.access_token));
    const orgs = z
      .array(z.object({ id: z.string().min(1), name: z.string() }))
      .parse(await get("api/orgs", value.access_token))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const org = orgs.find((entry) => entry.id === value.org_id) ?? orgs[0];
    return tokens(
      { ...value, org_id: undefined },
      {
        server,
        accountID: user.id,
        email: user.email,
        ...(org ? { orgID: org.id, orgName: org.name } : {}),
      },
    );
  }
  function tokens(value: z.infer<typeof granted>, data: OpencodeTokens["metadata"]) {
    return {
      access: value.access_token,
      refresh: value.refresh_token,
      expiresAt: now() + value.expires_in * 1000,
      metadata: value.org_id ? { ...data, orgID: value.org_id } : data,
    };
  }
  function readTokens({ files, expiresAt }: AgentCredential): OpencodeTokens {
    const file = files.find((entry) => entry.path === PATH);
    const value = stored.parse(JSON.parse(Buffer.from(file?.data ?? "", "base64").toString()));
    return { expiresAt, access: value.access, refresh: value.refresh, metadata: value.metadata };
  }
  function credential(value: OpencodeTokens): AgentCredential {
    const json = JSON.stringify({
      type: "oauth",
      methodID: "device",
      access: value.access,
      refresh: value.refresh,
      expires: value.expiresAt,
      metadata: value.metadata,
    });
    return {
      expiresAt: value.expiresAt,
      files: [{ path: PATH, data: Buffer.from(json).toString("base64") }],
    };
  }
  const signIn: AgentDeviceSignIn = {
    kind: "device",
    id: "device",
    billing: "subscription",
    runnerFiles({ files }) {
      if (files.length !== 1 || files[0]?.path !== PATH)
        throw new Error("Unsupported central credential");
      const file = files[0];
      const auth = JSON.parse(Buffer.from(file.data, "base64").toString());
      auth.refresh = "";
      return [{ path: file.path, data: Buffer.from(JSON.stringify(auth)).toString("base64") }];
    },
    async start() {
      const response = await post("auth/device/code", {
        client_id: CLIENT,
        supports_org_scope: true,
      });
      if (!response.ok) throw new Error("OpenCode device request failed");
      const value = z
        .object({
          device_code: z.string().min(1),
          user_code: z.string().min(1),
          verification_uri_complete: z.string().min(1),
          expires_in: z.number().finite().positive(),
          interval: z.number().int().min(1).max(900),
        })
        .parse(await response.json());
      const url = new URL(value.verification_uri_complete, server + "/");
      if (url.protocol !== "https:" && url.protocol !== "http:")
        throw new Error("OpenCode returned an invalid verification URL");
      return {
        deviceId: value.device_code,
        userCode: value.user_code,
        verificationUri: url.href,
        intervalSeconds: value.interval,
        expiresAt: now() + value.expires_in * 1000,
      };
    },
    async poll(device) {
      if (device.expiresAt <= now()) return { state: "expired" };
      const response = await post("auth/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.deviceId,
        client_id: CLIENT,
      });
      const body = await response.json().catch(() => null);
      const success = granted.safeParse(body);
      if (response.ok && success.success)
        return { state: "signed-in", credential: credential(await signedIn(success.data)) };
      const error = z.object({ error: z.string() }).safeParse(body);
      if (!error.success) throw new Error("OpenCode device poll failed");
      if (error.data.error === "authorization_pending") return { state: "pending" };
      if (error.data.error === "slow_down")
        return { state: "pending", intervalSeconds: Math.min(device.intervalSeconds + 5, 900) };
      if (error.data.error === "access_denied") return { state: "denied" };
      if (error.data.error === "expired_token") return { state: "expired" };
      throw new Error("OpenCode device poll failed");
    },
    async refresh(saved) {
      const previous = readTokens(saved);
      const response = await post("auth/device/token", {
        grant_type: "refresh_token",
        refresh_token: previous.refresh,
        client_id: CLIENT,
      });
      if (response.status === 401) return { state: "refused" };
      const body = await response.json();
      if (response.status === 400 && refusal.safeParse(body).success) return { state: "refused" };
      if (!response.ok) throw new Error("OpenCode token refresh failed");
      return credential(tokens(granted.parse(body), previous.metadata));
    },
  };
  return {
    definition: {
      kind: "agent-provider",
      name: "opencode",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
      settings: {
        schemaVersion: 1,
        scope: "workspace",
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            [GOOGLE_AI_PLAN_SETTING]: {
              type: "boolean",
              title: "Use a Google AI plan",
              description:
                "Work may run on accounts signed in with a Google AI plan. Google logs prompts, code and responses there.",
            },
          },
        },
        defaults: { [GOOGLE_AI_PLAN_SETTING]: true },
        repoOverrideKeys: [GOOGLE_AI_PLAN_SETTING],
      },
    },
    label: "OpenCode",
    runnerIntegrationId: "opencode",
    restoresSessions: true,
    usage: (saved) => opencodeUsage(saved, now, usageOrigin),
    // Why: OpenCode names a model "provider/model" with models.dev's own provider IDs.
    modelsDevModel(model) {
      const slash = model.indexOf("/");
      return slash > 0 && slash < model.length - 1
        ? { provider: model.slice(0, slash), model: model.slice(slash + 1) }
        : null;
    },
    signIns: [
      signIn,
      googlePlan(google),
      defineApiKeySignIn(
        "OpenRouter",
        "https://openrouter.ai/api/v1/key",
        (key) => ({ Authorization: `Bearer ${key}` }),
        request,
      ),
    ],
    defaultSignIn: { subscription: "device", api_key: "api-key" },
    inference: { protocols: ["openai-chat", "openai-responses", "anthropic-messages"] },
  };
}
