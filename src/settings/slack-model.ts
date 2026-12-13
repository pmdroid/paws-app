import { pawsPaths, readSlackAgentGate } from "../config";
import type { Db } from "../db";
import {
  SlackModelError,
  openSlackModelSettings,
  type SlackModelDraft,
  type SlackModelSettings,
} from "../slack-model";
import { isWorkspaceAdmin } from "../workspace";
import { slackAgentRouteClosed } from "./experimental";
import { json, localRequest, readJson, sameToken } from "./handler";

export const SLACK_MODEL_SETTINGS_PATH = "/api/settings/slack-model";
const KEY_PATH = "/api/settings/slack-model/key";
const CHECK_PATH = "/api/settings/slack-model/check";
const ACTIVATION_PATH = "/api/settings/slack-model/activation";

const METHODS: Record<string, readonly string[]> = {
  [SLACK_MODEL_SETTINGS_PATH]: ["GET", "PUT"],
  [KEY_PATH]: ["PUT", "DELETE"],
  [CHECK_PATH]: ["POST"],
  [ACTIVATION_PATH]: ["PUT"],
};

const DRAFT_FIELDS = new Set([
  "expectedRevision",
  "provider",
  "model",
  "timeoutMs",
  "maxSteps",
  "maxInputTokens",
  "maxOutputTokens",
  "requestsPerHour",
  "tokensPerDay",
  "privacyAcknowledged",
  "zeroDataRetention",
]);

const opened = new WeakMap<Db, Map<string, SlackModelSettings>>();

export function homeSlackModel(home: string, db: Db): SlackModelSettings {
  const byHome = opened.get(db) ?? new Map<string, SlackModelSettings>();
  opened.set(db, byHome);
  const existing = byHome.get(home);
  if (existing !== undefined) return existing;
  const settings = openSlackModelSettings({
    db,
    secretsDir: pawsPaths(home).secretsDir,
    enabled: async () => (await readSlackAgentGate(home)).enabled,
  });
  byHome.set(home, settings);
  return settings;
}

export type SlackModelSettingsOptions = {
  home: string;
  settings: SlackModelSettings;
  workspaceId: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
};

type Body = Record<string, unknown>;

function revisionOf(body: Body): number {
  const value = body.expectedRevision;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new SlackModelError("expectedRevision must be the revision you last read.");
  return value;
}

function draftOf(body: Body): SlackModelDraft {
  const unknown = Object.keys(body).filter((name) => !DRAFT_FIELDS.has(name));
  if (unknown.length > 0)
    throw new SlackModelError(`Unknown Slack model settings: ${unknown.sort().join(", ")}.`);
  const draft: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(body)) {
    if (name === "expectedRevision") continue;
    const ok =
      name === "provider" || name === "model"
        ? value === null || typeof value === "string"
        : name === "privacyAcknowledged" || name === "zeroDataRetention"
          ? typeof value === "boolean"
          : typeof value === "number";
    if (!ok) throw new SlackModelError(`${name} has the wrong type.`);
    draft[name] = value;
  }
  return draft as SlackModelDraft;
}

export async function handleSlackModelSettingsRequest(
  request: Request,
  options: SlackModelSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const allowed = METHODS[path];
  if (allowed === undefined) return null;
  const closed = await slackAgentRouteClosed(options.home);
  if (closed !== null) return closed;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Slack model settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can see or change the Slack model." }, 403);
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  const { settings, workspaceId } = options;
  const actor = options.userId ?? null;
  try {
    if (request.method === "GET") return json(await settings.read(workspaceId));
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
      return json({ error: "CSRF token missing" }, 403);
    const read = await readJson(request).catch(() => null);
    const body: Body =
      typeof read === "object" && read !== null && !Array.isArray(read) ? (read as Body) : {};
    if (path === CHECK_PATH) return json(await settings.check(workspaceId, actor));
    const revision = revisionOf(body);
    if (path === SLACK_MODEL_SETTINGS_PATH)
      return json(await settings.save(workspaceId, revision, draftOf(body), actor));
    if (path === ACTIVATION_PATH) {
      const agent = body.agent;
      if (agent !== "runner" && agent !== "api")
        throw new SlackModelError("agent must be runner or api.");
      return json(await settings.activate(workspaceId, revision, agent, actor));
    }
    if (request.method === "DELETE")
      return json(await settings.clearKey(workspaceId, revision, actor));
    if (typeof body.key !== "string") throw new SlackModelError("Enter the API key.");
    return json(await settings.replaceKey(workspaceId, revision, body.key, actor));
  } catch (error) {
    if (error instanceof SlackModelError) return json({ error: error.message }, error.status);
    throw error;
  }
}
