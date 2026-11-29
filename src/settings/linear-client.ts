import { join } from "node:path";
import { envSetting, envSettingRefusal, type EnvSource } from "../config";
import { openSecretAt, refreshStoredSecrets, sealSecret } from "../credentials";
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

export const LINEAR_CLIENT_SETTINGS_PATH = "/api/settings/linear-client";
const CLIENT_ROWS = ["linear-browser-client.json", "linear-client.json"] as const;

export async function handleLinearClientSettingsRequest(
  request: Request,
  options: LinearWebhookSecretSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== LINEAR_CLIENT_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can rotate the Linear client." }, 403);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const refusal = envSettingRefusal(options.env, "linear", ["clientId", "clientSecret"]);
  if (refusal !== null) return json({ error: refusal }, 409);
  const body = (await readJson(request).catch(() => null)) as Record<string, unknown> | null;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const clientSecret = text(body?.clientSecret);
  const clientId = body?.clientId === undefined ? null : text(body.clientId);
  if (![clientSecret, clientId ?? "-"].every((value) => /^\S{1,4096}$/.test(value)))
    return json(
      { error: "Enter the new client secret, and the new client ID if it changed." },
      400,
    );
  const pinned = ["LINEAR_APP_USER_ID", "LINEAR_VIEWER_ID"].find((name) => options.env[name]);
  if (clientId !== null && pinned)
    return json(
      { error: `Set by environment variable ${pinned}; a new client ID is a new app user` },
      409,
    );
  const dir = join(options.home, "secrets");
  let saved: { moved: boolean; reconnect: boolean } | null;
  try {
    saved = await options.store.transaction(function* (q) {
      const browser = yield* readSecretSteps(q, CLIENT_ROWS[0]);
      const stored = yield* readSecretSteps(q, CLIENT_ROWS[1]);
      const [name, row] = browser?.value ? [CLIENT_ROWS[0], browser] : [CLIENT_ROWS[1], stored];
      if (!row?.value) return null;
      const current = JSON.parse(openSecretAt(join(dir, name), row.value)) as Record<
        string,
        unknown
      >;
      const moved = (clientId ?? current.clientId) !== current.clientId;
      const reconnect = moved || current.reconnect === true;
      const next = { clientId: clientId ?? current.clientId, clientSecret, reconnect };
      const sealed = sealSecret(dir, CLIENT_ROWS[1], JSON.stringify(next));
      yield* writeSecretSteps(q, CLIENT_ROWS[1], sealed, stored?.version ?? null);
      if (browser?.value) yield* writeSecretSteps(q, CLIENT_ROWS[0], null, browser.version);
      return { moved, reconnect };
    });
  } catch (error) {
    journalCaught(error, "settings.linearClient.save", null);
    return json({ error: "Saving failed. The previous Linear client stays in use." }, 503);
  }
  if (saved === null) return json({ error: "Connect Linear before rotating its client." }, 409);
  await refreshStoredSecrets().catch((error: unknown) =>
    journalCaught(error, "settings.linearClient.refresh", null),
  );
  await options
    .audit(
      "settings.linear_client",
      `Rotated the Linear client ${saved.moved ? "ID and " : ""}secret`,
    )
    .catch((error: unknown) => journalCaught(error, "settings.linearClient.audit", null));
  const message = saved.reconnect ? { message: "Reconnect Linear to finish." } : {};
  return json({ rotated: true, reconnectRequired: saved.reconnect, ...message });
}
