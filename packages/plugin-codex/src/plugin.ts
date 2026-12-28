import {
  PLUGIN_API_VERSION,
  type AgentProvider,
  type AgentDeviceSignIn,
  type AgentCredential,
} from "../../../src/plugins/api";
import { z } from "zod";
import { codexUsage } from "./usage";
export type Tokens = z.infer<typeof shape> & { expiresAt: number };
const CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";
const shape = z.object({
  id_token: z.string().min(1),
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
});
function claims(token: string) {
  return z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()));
}
const refusal = z
  .object({ error: z.union([z.string(), z.object({ code: z.string() }).transform((e) => e.code)]) })
  .refine(({ error }) =>
    /^(invalid_grant|refresh_token_(expired|reused|invalidated))$/.test(error),
  );
// Why: Only these answers are about the refresh token. A 429 or a 5xx can pass.
async function refusesToken(response: Response) {
  if (response.status !== 400) return response.status === 401;
  return refusal.safeParse(await response.json().catch(() => null)).success;
}
const MODELS = [
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
];

// Why: "gpt-6.1-sol" is version 6.1 of "sol".
function codexModelFamily(model: string) {
  const [, version, family] = /^[a-z]+-(\d+(?:\.\d+)*)-(.+)$/.exec(model) ?? [];
  return family ? { family: family.toLowerCase(), version: version!.split(".").map(Number) } : null;
}

export function createCodexProvider(
  issuer = "https://auth.openai.com",
  now = Date.now,
  usageOrigin?: string,
): AgentProvider & { signIns: readonly [AgentDeviceSignIn] } {
  async function post(url: string, body: Record<string, string>, form = false) {
    return fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
      body: form ? new URLSearchParams(body) : JSON.stringify(body),
    });
  }
  async function tokens(response: Response, previous?: Tokens): Promise<Tokens> {
    if (!response.ok) throw new Error("Codex token request failed");
    const parsed = shape.parse({ ...previous, ...((await response.json()) as object) });
    const expiresAt = z.number().finite().positive().parse(claims(parsed.access_token).exp) * 1000;
    if (expiresAt <= now()) throw new Error("Codex returned an expired token");
    return { ...parsed, expiresAt };
  }
  function readTokens({ files, expiresAt }: AgentCredential): Tokens {
    return {
      ...shape.parse(JSON.parse(Buffer.from(files[0]!.data, "base64").toString()).tokens),
      expiresAt,
    };
  }
  function credential(value: Tokens): AgentCredential {
    const auth = claims(value.id_token)["https://api.openai.com/auth"] as
      | { chatgpt_account_id?: string }
      | undefined;
    const { expiresAt: _, ...storedTokens } = value;
    const json = JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: { ...storedTokens, account_id: auth?.chatgpt_account_id ?? null },
      last_refresh: new Date(now()).toISOString(),
    });
    return {
      expiresAt: value.expiresAt,
      files: [{ path: ".codex/auth.json", data: Buffer.from(json).toString("base64") }],
    };
  }
  const signIn: AgentDeviceSignIn = {
    kind: "device",
    id: "device",
    label: "ChatGPT plan",
    description:
      "Uses your ChatGPT plan and its Codex limits. You sign in at OpenAI with a code. Paws uses it where paws.yaml names no provider for Codex.",
    link: { label: "Codex limits of each plan", url: "https://learn.chatgpt.com/docs/pricing" },
    runnerFiles({ files }) {
      if (files.length !== 1 || files[0]?.path !== ".codex/auth.json")
        throw new Error("Unsupported central credential");
      const file = files[0];
      const auth = JSON.parse(Buffer.from(file.data, "base64").toString());
      auth.tokens.refresh_token = "";
      return [{ path: file.path, data: Buffer.from(JSON.stringify(auth)).toString("base64") }];
    },
    async start() {
      const response = await post(`${issuer}/api/accounts/deviceauth/usercode`, {
        client_id: CLIENT,
      });
      if (!response.ok) throw new Error("Codex device request failed");
      const value = z
        .object({
          device_auth_id: z.string().min(1),
          user_code: z.string().optional(),
          usercode: z.string().optional(),
          interval: z.coerce.number().int().min(1).max(900),
        })
        .parse(await response.json());
      return {
        deviceId: value.device_auth_id,
        userCode: z
          .string()
          .min(1)
          .parse(value.user_code ?? value.usercode),
        verificationUri: issuer + "/codex/device",
        intervalSeconds: value.interval,
        expiresAt: now() + 900_000,
      };
    },
    async poll(device) {
      if (device.expiresAt <= now()) return { state: "expired" };
      const response = await post(`${issuer}/api/accounts/deviceauth/token`, {
        device_auth_id: device.deviceId,
        user_code: device.userCode,
      });
      if ([403, 404].includes(response.status)) return { state: "pending" };
      if (!response.ok) {
        const error = z
          .object({ error: z.string() })
          .safeParse(await response.json().catch(() => null));
        if (error.success && error.data.error === "access_denied") return { state: "denied" };
        if (error.success && error.data.error === "expired_token") return { state: "expired" };
        throw new Error("Codex device poll failed");
      }
      const code = z
        .object({ authorization_code: z.string(), code_verifier: z.string() })
        .parse(await response.json());
      return {
        state: "signed-in",
        credential: credential(
          await tokens(
            await post(
              `${issuer}/oauth/token`,
              {
                grant_type: "authorization_code",
                client_id: CLIENT,
                code: code.authorization_code,
                code_verifier: code.code_verifier,
                redirect_uri: issuer + "/deviceauth/callback",
              },
              true,
            ),
          ),
        ),
      };
    },
    async refresh(saved) {
      const previous = readTokens(saved);
      const response = await post(`${issuer}/oauth/token`, {
        grant_type: "refresh_token",
        client_id: CLIENT,
        refresh_token: previous.refresh_token,
      });
      if (await refusesToken(response)) return { state: "refused" };
      return credential(await tokens(response, previous));
    },
  };
  return {
    definition: {
      kind: "agent-provider",
      name: "codex",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
    },
    label: "Codex",
    runnerIntegrationId: "codex",
    restoresSessions: true,
    skills: true,
    hooks: true,
    review: "command",
    modelFamily: codexModelFamily,
    usage: (saved) => codexUsage(saved, now, usageOrigin),
    models: () =>
      MODELS.map((id) => ({
        id,
        label: id,
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
        fast: false,
        ...(id === "gpt-6.1-sol" && { default: true }),
      })),
    modelsDev: { provider: "openai", prefix: "gpt-" },
    signIns: [signIn],
    defaultSignIn: { subscription: "device" },
    inference: { ownProvider: "openai", protocols: ["openai-responses"] },
  };
}
