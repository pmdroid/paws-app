import { z } from "zod";
import { ALERT_KINDS } from "../alerts";
import { readSetting, updateSetting, type Db } from "../db";
import { journalCaught } from "../journal";
import { SlackApiError, listSlackChannels, postSlackAlert, type SlackCall } from "../slack";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const ALERT_SETTINGS_PATH = "/api/settings/alerts";
const ALERT_SLACK_CHANNELS_PATH = "/api/settings/alerts/slack-channels";
const ALERT_TEST_PATH = "/api/settings/alerts/test";
export const ALERT_SETTINGS_PATHS = [
  ALERT_SETTINGS_PATH,
  ALERT_SLACK_CHANNELS_PATH,
  ALERT_TEST_PATH,
];
const KEY = "settings.alerts";
const alertKindSchema = z.enum(ALERT_KINDS.map(({ id }) => id));

const settingsSchema = z.object({
  slack: z
    .object({
      enabled: z.boolean(),
      channelId: z.string().trim().min(1).nullable(),
      channelName: z.string().nullable(),
      minSeverity: z.enum(["info", "warning", "critical"]),
      sendCleared: z.boolean(),
    })
    .refine(({ enabled, channelId }) => !enabled || channelId !== null, {
      message: "Choose a Slack channel before enabling Slack alerts.",
    }),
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
        slack: {
          enabled: false,
          channelId: null,
          channelName: null,
          minSeverity: "critical",
          sendCleared: true,
        },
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
  slackCall?: () => Promise<SlackCall | null>;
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
  if (path !== ALERT_SETTINGS_PATH) return handleSlackAlertRequest(request, options, path);
  if (request.method === "GET") {
    const { slack, muted } = await readAlertSettings(options.store);
    return json({ slack, muted, kinds: ALERT_KINDS });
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

async function handleSlackAlertRequest(
  request: Request,
  options: AlertSettingsOptions,
  path: string,
) {
  const test = path === ALERT_TEST_PATH;
  if (request.method !== (test ? "POST" : "GET")) return json({ error: "Method not allowed" }, 405);
  if (test && !sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const saved = test ? await readAlertSettings(options.store) : null;
  const channelId = saved?.slack.channelId;
  if (saved?.workspaceId !== undefined && saved.workspaceId !== options.workspaceId)
    return json({ ok: false, error: "workspace_mismatch" }, 403);
  if (test && !channelId) return json({ ok: false, error: "no_channel" }, 400);
  try {
    const call = await options.slackCall?.();
    if (!call) return json({ ok: false, error: "slack_not_connected" }, 400);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    if (!channelId) return json({ channels: await listSlackChannels(call, signal) });
    await postSlackAlert(call, channelId, "*Test* · Paws alerts reach this channel", signal);
    return json({ ok: true });
  } catch (error) {
    if (error instanceof SlackApiError) return json({ ok: false, error: error.code }, 502);
    journalCaught(error, "alerts.handleSlackAlertRequest", null);
    return json({ ok: false, error: "slack_unavailable" }, 502);
  }
}
