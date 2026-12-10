import {
  parsePlanningSettings,
  planningSettings,
  readSettingSections,
  writePlanningSettings,
  type PlanningSettings,
} from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const PLANNING_SETTINGS_PATH = "/api/settings/planning";

export type PlanningSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handlePlanningSettingsRequest(
  request: Request,
  options: PlanningSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== PLANNING_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Planning settings are only available on the local Paws origin" }, 403);
  const listing = () => json(planningSettings(readSettingSections(options.home)["planning"]));
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can change planning sessions." }, 403);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let settings: PlanningSettings;
  try {
    settings = parsePlanningSettings(await readJson(request));
  } catch (error) {
    journalCaught(error, "planning.handlePlanningSettingsRequest.parse", null);
    return json(
      { error: error instanceof Error ? error.message : "Invalid planning settings" },
      400,
    );
  }
  await writePlanningSettings(options.home, settings);
  await options.audit(
    "settings.planning",
    `Set planning sessions (experimental) ${settings.enabled ? "on" : "off"}`,
  );
  return listing();
}
