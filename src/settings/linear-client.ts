import { join } from "node:path";
import { envSetting, envSettingRefusal } from "../config";
import { readSecretFile, saveSecrets, secretFileExists } from "../credentials";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const LINEAR_CLIENT_SETTINGS_PATH = "/api/settings/linear-client";

const CLIENT_ROWS = ["linear-browser-client.json", "linear-client.json"];

type LinearClientSettingsOptions = {
  home: string;
  csrfToken: string;
  env: Record<string, string | undefined>;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
  fetch?: typeof fetch;
};

export async function handleLinearClientSettingsRequest(
  request: Request,
  options: LinearClientSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== LINEAR_CLIENT_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "The Linear client is only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can rotate the Linear client." }, 403);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const refusal = envSettingRefusal(options.env, "linear");
  if (refusal !== null) return json({ error: refusal }, 409);
  const body = (await readJson(request).catch(() => null)) as Record<string, unknown> | null;
  const [clientId, clientSecret, webhookSecret] = (
    ["clientId", "clientSecret", "webhookSecret"] as const
  ).map((name) => (typeof body?.[name] === "string" ? body[name].trim() : "")) as [
    string,
    string,
    string,
  ];
  if (![clientId, clientSecret, webhookSecret].every((value) => /^\S{1,4096}$/.test(value)))
    return json({ error: "Enter the new client ID, client secret and webhook secret." }, 400);
  const secretsDir = join(options.home, "secrets");
  const clientRows = CLIENT_ROWS.filter((name) => secretFileExists(join(secretsDir, name)));
  if (clientRows.length === 0)
    return json({ error: "Set up the Linear client before rotating it." }, 409);
  const failed = await checkClient(options.fetch ?? fetch, {
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: `${options.trustedOrigin ?? url.origin}/auth/linear/callback`,
  });
  if (failed !== null) return json({ error: failed }, 422);
  const client = JSON.stringify({ clientId, clientSecret });
  try {
    await saveSecrets([
      ...clientRows.map((name) => ({ path: join(secretsDir, name), value: client })),
      { path: join(secretsDir, "linear-webhook"), value: webhookSecret },
    ]);
  } catch (error) {
    journalCaught(error, "settings.linearClient.save", null);
    return json({ error: "Saving failed. The previous Linear client stays in use." }, 503);
  }
  await options
    .audit("settings.linear_client", "Rotated the Linear client and webhook secret")
    .catch((error: unknown) => journalCaught(error, "settings.linearClient.audit", null));
  return json({ rotated: true, restartRequired: true });
}

export function linearWebhookSecret(
  home: string,
  env: Record<string, string | undefined>,
): string | null {
  const environment = envSetting(env, "linear", "webhookSecret");
  if (environment !== undefined) return environment;
  try {
    return readSecretFile(join(home, "secrets", "linear-webhook"), false)?.trim() || null;
  } catch (error) {
    journalCaught(error, "settings.linearClient.webhookSecret", null);
    return null;
  }
}

async function checkClient(fetchImpl: typeof fetch, form: Record<string, string>) {
  const response = await fetchImpl("https://api.linear.app/oauth/token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: "paws-check", ...form }),
  }).catch((error: unknown) => void journalCaught(error, "settings.linearClient.check", null));
  if (response === undefined) return "Linear could not be reached to check the new client.";
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (body?.error === "invalid_grant") return null;
  if (body?.error === "invalid_client" || response.status === 401)
    return "Linear did not accept the new client ID and secret.";
  return `Linear could not check the new client (HTTP ${response.status}).`;
}
