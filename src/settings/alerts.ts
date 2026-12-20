import { z } from "zod";
import { ALERT_KINDS } from "../alerts";
import { readSetting, updateSetting, type Db } from "../db";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const ALERT_SETTINGS_PATH = "/api/settings/alerts";
export const ALERT_SETTINGS_PATHS = [ALERT_SETTINGS_PATH];
const KEY = "settings.alerts";
const alertKindSchema = z.enum(ALERT_KINDS.map(({ id }) => id));

const settingsSchema = z.object({
  muted: z.array(alertKindSchema),
});

const storedSettingsSchema = settingsSchema.extend({
  muted: z
    .array(z.string())
    .transform((muted) => muted.filter((id) => alertKindSchema.safeParse(id).success)),
  workspaceId: z.string().optional(),
});

export async function readAlertSettings(db: Db): Promise<z.infer<typeof storedSettingsSchema>> {
  const stored = await readSetting(db, KEY);
  return stored === null
    ? {
        muted: [],
      }
    : storedSettingsSchema.parse(JSON.parse(stored));
}

type AlertSettingsOptions = {
  store: Db;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  workspaceId?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handleAlertSettingsRequest(
  request: Request,
  options: AlertSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!ALERT_SETTINGS_PATHS.includes(path)) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Alert settings are only available on the local Paws origin." }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can access alert settings." }, 403);
  if (request.method === "GET") {
    const { muted } = await readAlertSettings(options.store);
    return json({ muted, kinds: ALERT_KINDS });
  }
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);

  let body: unknown;
  try {
    body = await readJson(request);
  } catch (error) {
    journalCaught(error, "alerts.handleAlertSettingsRequest.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  const parsed = settingsSchema.safeParse(body);
  if (!parsed.success)
    return json({ error: parsed.error.issues[0]?.message ?? "Invalid alert settings." }, 400);

  const settings = parsed.data;
  await updateSetting(options.store, KEY, () =>
    JSON.stringify({ ...settings, workspaceId: options.workspaceId }),
  );
  await options.audit("settings.alerts.saved", "Saved alert settings");
  return json({ ...settings, kinds: ALERT_KINDS });
}
