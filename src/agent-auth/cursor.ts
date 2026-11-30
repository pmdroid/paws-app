import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthProvider } from "./codex";
type CursorTokens = {
  access_token: string;
  refresh_token: string;
  user_id: string;
  create_time: string;
  expiresAt: number;
};
const SCOPE = "cursor::session";
const PATH = ".grok/auth.json";
const SIGN_IN_MS = 600_000;
const HEADERS = {
  "content-type": "application/json",
  "x-cursor-client-type": "cli",
  "x-cursor-host-app-name": "grok-build",
};
const stored = z.object({
  key: z.string().min(1),
  refresh_token: z.string().min(1),
  user_id: z.string().min(1),
  create_time: z.string(),
});
export class CursorSignInFailed extends Error {}
function identity(token: string) {
  return z
    .object({ sub: z.string().min(1), exp: z.number().finite().positive() })
    .parse(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString() || "{}"));
}
export function createCursorProvider(
  backend = "https://api2.cursor.sh",
  website = "https://cursor.com",
  now = Date.now,
): AuthProvider<CursorTokens> {
  async function post(path: string, body: Record<string, string>) {
    return fetch(backend + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: HEADERS,
      body: JSON.stringify(body),
    });
  }
  function tokens(access: string, refresh: string, previous?: CursorTokens): CursorTokens {
    const claims = identity(access);
    if (previous && claims.sub !== previous.user_id) throw new Error("Cursor account changed");
    return {
      access_token: access,
      refresh_token: refresh,
      user_id: claims.sub,
      create_time: previous?.create_time ?? new Date(now()).toISOString(),
      expiresAt: claims.exp * 1000,
    };
  }
  return {
    async startDevice() {
      const uuid = randomUUID();
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const link = new URL("/loginDeepControl", website);
      link.search = new URLSearchParams({
        challenge,
        uuid,
        mode: "login",
        redirectTarget: "cli",
        surface: "grok-build",
      }).toString();
      return {
        deviceId: `${uuid}:${verifier}`,
        userCode: "",
        verificationUri: link.href,
        interval: 2,
        expiresAt: now() + SIGN_IN_MS,
      };
    },
    async pollDevice(device) {
      if (device.expiresAt <= now()) return { state: "expired" };
      const [uuid = "", verifier = ""] = device.deviceId.split(":");
      const response = await post("/auth/poll", { uuid, verifier });
      if (response.status === 404) return { state: "pending" };
      const failed = new CursorSignInFailed(`Cursor sign-in failed (HTTP ${response.status})`);
      if (response.status !== 200) throw failed;
      const value = z
        .object({ accessToken: z.string().min(1), refreshToken: z.string().min(1) })
        .safeParse(await response.json().catch(() => null));
      if (!value.success) throw failed;
      try {
        return {
          state: "signed-in",
          tokens: tokens(value.data.accessToken, value.data.refreshToken),
        };
      } catch {
        throw failed;
      }
    },
    async refresh(previous) {
      const response = await post("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: previous.refresh_token,
      });
      if (!response.ok) throw new Error(`Cursor refresh failed (HTTP ${response.status})`);
      const value = z
        .object({ access_token: z.string().min(1), shouldLogout: z.literal(false).optional() })
        .parse(await response.json());
      return tokens(value.access_token, previous.refresh_token, previous);
    },
    storedTokens(files) {
      const file = files.find((entry) => entry.path === PATH);
      const map = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(Buffer.from(file?.data ?? "", "base64").toString()));
      const value = stored.parse(map[SCOPE]);
      return {
        access_token: value.key,
        refresh_token: value.refresh_token,
        user_id: value.user_id,
        create_time: value.create_time,
      };
    },
    credentialFiles(value) {
      const json = JSON.stringify({
        [SCOPE]: {
          key: value.access_token,
          auth_mode: "oidc",
          create_time: value.create_time,
          user_id: value.user_id,
          email: null,
          coding_data_retention_opt_out: true,
          refresh_token: value.refresh_token,
          expires_at: new Date(value.expiresAt).toISOString(),
          oidc_issuer: website,
        },
      });
      return [{ path: PATH, data: Buffer.from(json).toString("base64") }];
    },
  };
}
