import { join } from "node:path";
import { envSetting, envSettingRefusal, type EnvSource } from "../config";
import { openSecretAt, sealSecret } from "../credentials";
import { readSecretSteps, writeSecretSteps, type Db } from "../db";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const LINEAR_WEBHOOK_SECRET_SETTINGS_PATH = "/api/settings/linear-client/webhook-secret";

type LinearWebhookSecretSettingsOptions = {
  store: Db;
  home: string;
  csrfToken: string;
  env: EnvSource;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handleLinearWebhookSecretSettingsRequest(
  request: Request,
  options: LinearWebhookSecretSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== LINEAR_WEBHOOK_SECRET_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can rotate the Linear webhook secret." }, 403);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const refusal = envSettingRefusal(options.env, "linear", ["webhookSecret"]);
  if (refusal !== null) return json({ error: refusal }, 409);
  const body = (await readJson(request).catch(() => null)) as Record<string, unknown> | null;
  const value = typeof body?.webhookSecret === "string" ? body.webhookSecret.trim() : "";
  if (!/^\S{1,4096}$/.test(value)) return json({ error: "Enter the new webhook secret." }, 400);
  try {
    const sealed = sealSecret(join(options.home, "secrets"), "linear-webhook", value);
    await options.store.transaction(function* (q) {
      const row = yield* readSecretSteps(q, "linear-webhook");
      yield* writeSecretSteps(q, "linear-webhook", sealed, row?.version ?? null);
    });
  } catch (error) {
    journalCaught(error, "settings.linearWebhookSecret.save", null);
    return json({ error: "Saving failed. The previous webhook secret stays in use." }, 503);
  }
  await options
    .audit("settings.linear_webhook_secret", "Rotated the Linear webhook secret")
    .catch((error: unknown) => journalCaught(error, "settings.linearWebhookSecret.audit", null));
  return json({ rotated: true });
}

export async function linearWebhookSecret(store: Db, home: string, env: EnvSource) {
  const environment = envSetting(env, "linear", "webhookSecret");
  if (environment !== undefined) return environment;
  try {
    const row = await store.run((q) => readSecretSteps(q, "linear-webhook"));
    if (!row?.value) return null;
    return openSecretAt(join(home, "secrets", "linear-webhook"), row.value).trim() || null;
  } catch (error) {
    journalCaught(error, "settings.linearWebhookSecret.read", null);
    return null;
  }
}
