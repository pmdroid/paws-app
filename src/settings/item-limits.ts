import { send, readBody } from "../http-contract";
import { resourceContracts as routes } from "./http-contracts";
import { JsonBodyError } from "../webhook-body";
import {
  readItemLimitSettings,
  readSettingSections,
  writeItemLimits,
  type StoredItemLimits,
} from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { localRequest, sameToken } from "./handler";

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
  const op = request.method === "PUT" ? routes.saveItems : routes.items;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, {
      error: "Item limit settings are only available on the local Paws origin",
    });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can see and change item limits." });
  const listing = () => {
    try {
      return send(op, 200, readItemLimitSettings(readSettingSections(options.home)));
    } catch (error) {
      journalCaught(error, "item-limits.handleItemLimitSettingsRequest.read", null);
      return send(op, 503, { error: "Item limit settings could not be read" });
    }
  };
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return send(op, 405, { error: "Method not allowed" });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let settings: StoredItemLimits;
  try {
    settings = await readBody(routes.saveItems, request, 128 * 1024);
  } catch (error) {
    if (error instanceof JsonBodyError)
      return send(op, 400, {
        error:
          error.reason === "size"
            ? "Body too large"
            : error.reason === "missing"
              ? "Missing body"
              : "Expected JSON",
      });
    journalCaught(error, "item-limits.handleItemLimitSettingsRequest.parse", null);
    return send(op, 400, { error: error instanceof Error ? error.message : "Invalid item limits" });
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
