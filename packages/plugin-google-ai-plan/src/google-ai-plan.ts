import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { AgentBrowserSignIn } from "../../../src/plugins/api";

export const GOOGLE_AI_PLAN = "google-ai-plan";
// Why: OpenCode's runner side reads the sign-in from this file.
const GOOGLE_AI_PLAN_FILE = ".paws/opencode-google-ai-plan.json";
export const GOOGLE_AI_PLAN_SETTING = "googleAiPlan";
export const GOOGLE_AI_PLAN_MODELS = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
].map((id) => `${GOOGLE_AI_PLAN}/${id}`);

export const GOOGLE_AI_PLAN_NOTICE = {
  text: "Requests on your Google AI Ultra plan follow Google's Unpaid Services Terms: Google logs prompts, code and responses to improve its models, including through human review.",
  url: "https://ai.google.dev/gemini-api/terms#unpaid-services",
} as const;
const CLIENT_ID = "680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com";
const CLIENT_SECRET = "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";
const QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
const REDIRECT = "http://127.0.0.1:8085/oauth2callback";
const FLOW_MS = 600_000;

const Key = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string(),
  y: z.string(),
  d: z.string(),
});
const Metadata = z.object({
  email: z.string(),
  sub: z.string(),
  dpopKey: Key,
  dpopNonce: z.string().optional(),
});
const Stored = z.object({ access: z.string(), refresh: z.string(), metadata: Metadata });
const Granted = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().finite().positive(),
  scope: z.string().optional(),
  id_token: z.string().optional(),
});
export type GoogleTokens = z.infer<typeof Stored> & { expiresAt: number };
export type GoogleFlow = {
  state: string;
  nonce: string;
  verifier: string;
  key: z.infer<typeof Key>;
  expiresAt: number;
};
export class GoogleSignInError extends Error {
  constructor(
    message: string,
    readonly keepsFlow = false,
  ) {
    super(message);
  }
}

class GoogleGrantRefused extends GoogleSignInError {}

const random = (bytes: number) => randomBytes(bytes).toString("base64url");
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function createGoogleAiPlanProvider(
  endpoints: { authorize?: string; token?: string; revoke?: string } = {},
  now = Date.now,
) {
  const authorize = endpoints.authorize ?? "https://accounts.google.com/o/oauth2/v2/auth";
  const tokenUrl = endpoints.token ?? "https://oauth2.googleapis.com/token";
  const revokeUrl = endpoints.revoke ?? "https://oauth2.googleapis.com/revoke";
  async function proof(key: z.infer<typeof Key>, jti: string, nonce?: string) {
    const url = new URL(tokenUrl);
    const header = encode({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: { kty: key.kty, crv: key.crv, x: key.x, y: key.y },
    });
    const payload = encode({
      jti,
      htm: "POST",
      htu: url.origin + url.pathname,
      iat: Math.floor(now() / 1000),
      ...(nonce ? { nonce } : {}),
    });
    const algorithm = { name: "ECDSA", namedCurve: "P-256" };
    const signer = await crypto.subtle.importKey("jwk", key, algorithm, false, ["sign"]);
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      signer,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${Buffer.from(signature).toString("base64url")}`;
  }
  async function post(form: Record<string, string>, key: z.infer<typeof Key>, nonce?: string) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(tokenUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          DPoP: await proof(key, random(24), nonce),
        },
        body: new URLSearchParams({ ...form, client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
      });
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      const next = response.headers.get("dpop-nonce") ?? nonce;
      if (response.ok) return { granted: Granted.parse(body), nonce: next };
      if (body?.error === "use_dpop_nonce" && next && next !== nonce && attempt < 2) {
        nonce = next;
        continue;
      }
      if (body?.error === "invalid_grant")
        throw new GoogleGrantRefused("Google refused the grant (invalid_grant). Sign in again.");
      throw new GoogleSignInError("Google refused the token request.");
    }
  }
  function tokens(
    granted: z.infer<typeof Granted>,
    refresh: string,
    metadata: GoogleTokens["metadata"],
  ): GoogleTokens {
    return {
      access: granted.access_token,
      refresh,
      expiresAt: now() + granted.expires_in * 1000,
      metadata,
    };
  }
  return {
    async start(reconsent: boolean) {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ]);
      const flow: GoogleFlow = {
        state: random(32),
        nonce: random(32),
        verifier: random(48),
        key: Key.parse(await crypto.subtle.exportKey("jwk", pair.privateKey)),
        expiresAt: now() + FLOW_MS,
      };
      const url = new URL(authorize);
      url.search = new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
        response_type: "code",
        scope: `openid email profile ${QUOTA_SCOPE}`,
        access_type: "offline",
        code_challenge: sha256(flow.verifier),
        code_challenge_method: "S256",
        state: flow.state,
        nonce: flow.nonce,
        ...(reconsent ? { prompt: "consent" } : {}),
      }).toString();
      return { url: url.href, flow };
    },
    async finish(flow: GoogleFlow, pasted: string) {
      if (flow.expiresAt <= now()) throw new GoogleSignInError("The sign-in expired. Start again.");
      const params = URL.canParse(pasted) ? new URL(pasted).searchParams : new URLSearchParams();
      if (params.get("state") !== flow.state)
        throw new GoogleSignInError("The pasted address is not from this sign-in.", true);
      const code = params.get("code");
      if (!code) throw new GoogleSignInError("Google did not return a sign-in code.", true);
      const { granted, nonce } = await post(
        {
          grant_type: "authorization_code",
          code,
          code_verifier: flow.verifier,
          redirect_uri: REDIRECT,
        },
        flow.key,
      );
      if (!granted.scope?.split(" ").includes(QUOTA_SCOPE))
        throw new GoogleSignInError("Google did not grant access to the plan's allowance.");
      const claims = z
        .object({
          iss: z.string(),
          aud: z.string(),
          exp: z.number(),
          nonce: z.string().optional(),
          email: z.string(),
          sub: z.string(),
        })
        .safeParse(
          JSON.parse(
            Buffer.from(granted.id_token?.split(".")[1] ?? "", "base64url").toString() || "null",
          ),
        );
      if (
        !claims.success ||
        !["https://accounts.google.com", "accounts.google.com"].includes(claims.data.iss) ||
        claims.data.aud !== CLIENT_ID ||
        claims.data.nonce !== flow.nonce ||
        claims.data.exp * 1000 < now() - 60_000
      )
        throw new GoogleSignInError("Google returned an unexpected identity. Sign in again.");
      if (!granted.refresh_token) return null;
      return tokens(granted, granted.refresh_token, {
        email: claims.data.email,
        sub: claims.data.sub,
        dpopKey: flow.key,
        ...(nonce ? { dpopNonce: nonce } : {}),
      });
    },
    async refresh(previous: GoogleTokens) {
      const { granted, nonce } = await post(
        { grant_type: "refresh_token", refresh_token: previous.refresh },
        previous.metadata.dpopKey,
        previous.metadata.dpopNonce,
      );
      return tokens(granted, granted.refresh_token ?? previous.refresh, {
        ...previous.metadata,
        ...(nonce ? { dpopNonce: nonce } : {}),
      });
    },
    async revoke(refresh: string) {
      const response = await fetch(revokeUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refresh }),
      });
      if (!response.ok && response.status !== 400)
        throw new GoogleSignInError("Google could not revoke the sign-in. Try again.");
    },
    storedTokens(files: readonly { path: string; data: string }[]) {
      const file = files.find((entry) => entry.path === GOOGLE_AI_PLAN_FILE);
      return Stored.parse(JSON.parse(Buffer.from(file?.data ?? "", "base64").toString()));
    },
    credentialFiles(value: GoogleTokens) {
      const json = JSON.stringify({
        type: "oauth",
        methodID: GOOGLE_AI_PLAN,
        access: value.access,
        refresh: value.refresh,
        expires: value.expiresAt,
        metadata: value.metadata,
      });
      return [{ path: GOOGLE_AI_PLAN_FILE, data: Buffer.from(json).toString("base64") }];
    },
  };
}
export type GoogleAiPlanProvider = ReturnType<typeof createGoogleAiPlanProvider>;

export function googlePlan(
  oauth: GoogleAiPlanProvider,
): AgentBrowserSignIn & { agent: "opencode" } {
  const credential = (tokens: GoogleTokens) => ({
    files: oauth.credentialFiles(tokens),
    expiresAt: tokens.expiresAt,
  });
  return {
    agent: "opencode",
    kind: "browser",
    id: GOOGLE_AI_PLAN,
    label: "Google AI plan",
    description: "Uses your Google AI plan and its limits, for Gemini models only.",
    link: { label: "Google's terms for this plan", url: GOOGLE_AI_PLAN_NOTICE.url },
    models: GOOGLE_AI_PLAN_MODELS,
    neededSetting: GOOGLE_AI_PLAN_SETTING,
    quotaRecheckMs: 24 * 60 * 60_000,
    notice: GOOGLE_AI_PLAN_NOTICE,
    start: ({ askConsentAgain }) => oauth.start(askConsentAgain),
    async finish(flow, pasted) {
      try {
        const tokens = await oauth.finish(flow as GoogleFlow, pasted);
        return tokens
          ? { state: "signed-in", credential: credential(tokens) }
          : {
              state: "ask-consent-again",
              message: "Google returned no refresh token. Sign in again.",
            };
      } catch (error) {
        if (!(error instanceof GoogleSignInError)) throw error;
        return { state: "refused", message: error.message, canRetry: error.keepsFlow };
      }
    },
    async refresh({ files, expiresAt }) {
      try {
        return credential(await oauth.refresh({ ...oauth.storedTokens(files), expiresAt }));
      } catch (error) {
        if (error instanceof GoogleGrantRefused) return { state: "refused" };
        throw error;
      }
    },
    revoke: ({ files }) => oauth.revoke(oauth.storedTokens(files).refresh),
    accountName({ files }) {
      const file = files.find((entry) => entry.path === GOOGLE_AI_PLAN_FILE);
      if (!file) return null;
      return z
        .object({ metadata: z.object({ email: z.string() }) })
        .parse(JSON.parse(Buffer.from(file.data, "base64").toString())).metadata.email;
    },
    runnerFiles({ files }) {
      const [file] = files;
      if (files.length !== 1 || file?.path !== GOOGLE_AI_PLAN_FILE)
        throw new Error("Unsupported central credential");
      const auth = JSON.parse(Buffer.from(file.data, "base64").toString());
      auth.refresh = "";
      return [{ path: file.path, data: Buffer.from(JSON.stringify(auth)).toString("base64") }];
    },
  };
}
