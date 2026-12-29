import {
  parseItemLimitSettings,
  readItemLimitSettings,
  readSettingSections,
  writeItemLimits,
  type StoredItemLimits,
} from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const ITEM_LIMIT_SETTINGS_PATH = "/api/settings/item-limits";

export type ItemLimitSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handleItemLimitSettingsRequest(
  request: Request,
  options: ItemLimitSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== ITEM_LIMIT_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Item limit settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can see and change item limits." }, 403);
  const listing = () => {
    try {
      return json(readItemLimitSettings(readSettingSections(options.home)));
    } catch (error) {
      journalCaught(error, "item-limits.handleItemLimitSettingsRequest.read", null);
      return json({ error: "Item limit settings could not be read" }, 503);
    }
  };
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let settings: StoredItemLimits;
  try {
    settings = parseItemLimitSettings(await readJson(request));
  } catch (error) {
    journalCaught(error, "item-limits.handleItemLimitSettingsRequest.parse", null);
    return json({ error: error instanceof Error ? error.message : "Invalid item limits" }, 400);
  }
  await writeItemLimits(options.home, settings);
  const shown = (value: number | undefined, unit: string) =>
    value === undefined ? "no limit" : `${value}${unit}`;
  await options.audit(
    "settings.item_limits",
    `Set item limits: ${shown(settings.turns, " turns")}, ${shown(settings.spendUsd, " USD")}`,
  );
  return listing();
}
