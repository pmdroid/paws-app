import { SUPPORTED_AGENTS } from "../core";
import { z } from "zod";
import { readSetting, updateSetting, type Db } from "../db";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const AGENT_UPDATE_SETTINGS_PATH = "/api/settings/agent-updates";
const KEY = "settings.agent-updates";
const agentNames: readonly string[] = SUPPORTED_AGENTS;

const settingsSchema = z
  .object({
    newRunners: z.boolean(),
    daily: z.boolean(),
    hourUtc: z.number().int().min(0).max(23),
    agents: z.record(z.string(), z.boolean()),
  })
  .transform((settings) => ({
    ...settings,
    agents: Object.fromEntries(agentNames.map((name) => [name, settings.agents[name] ?? true])),
  }));

export type AgentUpdateSettings = z.infer<typeof settingsSchema>;

export async function readAgentUpdateSettings(db: Db): Promise<AgentUpdateSettings> {
  const stored = await readSetting(db, KEY);
  return settingsSchema.parse(
    stored === null
      ? { newRunners: true, daily: true, hourUtc: 10, agents: {} }
      : JSON.parse(stored),
  );
}

type AgentUpdateSettingsOptions = {
  store: Db;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handleAgentUpdateSettingsRequest(
  request: Request,
  options: AgentUpdateSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== AGENT_UPDATE_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json(
      { error: "Agent update settings are only available on the local Paws origin" },
      403,
    );
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can access agent update settings." }, 403);
  if (request.method === "GET")
    return json({
      ...(await readAgentUpdateSettings(options.store)),
      agentNames,
      lastDaily: await readSetting(options.store, "agent-updates.last-daily"),
    });
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);

  let body: unknown;
  try {
    body = await readJson(request);
  } catch (error) {
    journalCaught(error, "agent-updates.handleAgentUpdateSettingsRequest.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  if (
    !isRecord(body) ||
    !isRecord(body.agents) ||
    Object.keys(body.agents).some((name) => !agentNames.includes(name))
  )
    return json({ error: "Send an agents object containing only known agent names." }, 400);
  const parsed = settingsSchema.safeParse(body);
  if (!parsed.success)
    return json(
      {
        error:
          "Send boolean update flags, an integer hourUtc from 0 to 23, and known agents with boolean values.",
      },
      400,
    );
  const settings = parsed.data;
  await updateSetting(options.store, KEY, () => JSON.stringify(settings));
  await options.audit("settings.agent_updates.saved", "Saved agent update settings");
  return json({ ...settings, agentNames });
}
