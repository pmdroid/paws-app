import { send, readBody } from "../http-contract";
import { resourceContracts as routes } from "./http-contracts";
import { JsonBodyError } from "../webhook-body";
import {
  loadSettings,
  maxAwakeMsFrom,
  readTimeLimitSettings,
  writeTimeLimits,
  type StoredTimeLimits,
} from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { localRequest, sameToken } from "./handler";

export const TIME_LIMIT_SETTINGS_PATH = "/api/settings/time-limits";

export type TimeLimitSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handleTimeLimitSettingsRequest(
  request: Request,
  options: TimeLimitSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== TIME_LIMIT_SETTINGS_PATH) return null;
  const op = request.method === "PUT" ? routes.saveTime : routes.time;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, {
      error: "Time limit settings are only available on the local Paws origin",
    });
  const listing = () => {
    try {
      return send(op, 200, readTimeLimitSettings(loadSettings(options.home), maxAwakeMsFrom()));
    } catch (error) {
      journalCaught(error, "time-limits.handleTimeLimitSettingsRequest.read", null);
      return send(op, 503, { error: "Time limit settings could not be read" });
    }
  };
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return send(op, 405, { error: "Method not allowed" });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can change time limits." });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let settings: StoredTimeLimits;
  try {
    settings = (await readBody(routes.saveTime, request, 128 * 1024)).default;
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
    journalCaught(error, "time-limits.handleTimeLimitSettingsRequest.parse", null);
    return send(op, 400, { error: error instanceof Error ? error.message : "Invalid time limits" });
  }
  await writeTimeLimits(options.home, settings);
  await options.audit(
    "settings.time_limits",
    `Set the implementation time limit to ${settings.implementationMinutes} min`,
  );
  return listing();
}
