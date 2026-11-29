import { join } from "node:path";
import { envSetting, envSettingRefusal } from "../config";
import { readSecretFile, saveSecret, secretFileExists } from "../credentials";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const LINEAR_CLIENT_SETTINGS_PATH = "/api/settings/linear-client";

type LinearClientSettingsOptions = {
  home: string;
  csrfToken: string;
  env: Record<string, string | undefined>;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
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
    return json({ error: "Only workspace admins can rotate the Linear webhook secret." }, 403);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const body = (await readJson(request).catch(() => null)) as Record<string, unknown> | null;
  if (body?.clientId !== undefined || body?.clientSecret !== undefined)
    return json({ error: "Client rotation follows in PAS-2898." }, 400);
  const refusal = envSettingRefusal(options.env, "linear", ["webhookSecret"]);
  if (refusal !== null) return json({ error: refusal }, 409);
  const webhookSecret = typeof body?.webhookSecret === "string" ? body.webhookSecret.trim() : "";
  if (!/^\S{1,4096}$/.test(webhookSecret))
    return json({ error: "Enter the new webhook secret." }, 400);
  const path = join(options.home, "secrets", "linear-webhook");
  if (!secretFileExists(path))
    return json({ error: "Set up the Linear webhook secret before rotating it." }, 409);
  try {
    await saveSecret(path, webhookSecret);
  } catch (error) {
    journalCaught(error, "settings.linearClient.save", null);
    return json({ error: "Saving failed. The previous webhook secret stays in use." }, 503);
  }
  await options
    .audit("settings.linear_client", "Rotated the Linear webhook secret")
    .catch((error: unknown) => journalCaught(error, "settings.linearClient.audit", null));
  return json({ rotated: true });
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
