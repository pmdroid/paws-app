import { send, readBody } from "../http-contract";
import { bodyErrors, workflowContracts as routes } from "./http-contracts";
import { JsonBodyError } from "../webhook-body";
import {
  experimentalSettings,
  writeExperimentalSettings,
  type ExperimentalSettings,
} from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { localRequest, sameToken } from "./handler";

export const EXPERIMENTAL_SETTINGS_PATH = "/api/settings/experimental";

export type ExperimentalSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

const NAMES: Record<keyof ExperimentalSettings, string> = {
  prLabelTool: "the pull request label tool",
  pullRequestArtifacts: "pull request artifacts",
  notebookFlush: "the notebook turn after work",
};

export async function handleExperimentalSettingsRequest(
  request: Request,
  options: ExperimentalSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== EXPERIMENTAL_SETTINGS_PATH) return null;
  const op = request.method === "PUT" ? routes.saveExperimental : routes.experimental;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, {
      error: "Experimental settings are only available on the local Paws origin",
    });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, {
      error: "Only workspace admins can see and change experimental features.",
    });
  const listing = () => send(op, 200, experimentalSettings(options.home));
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return send(op, 405, { error: "Method not allowed" });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let change: Partial<ExperimentalSettings>;
  try {
    change = await readBody(routes.saveExperimental, request, 128 * 1024);
  } catch (error) {
    if (error instanceof JsonBodyError) return send(op, 400, { error: bodyErrors[error.reason] });
    journalCaught(error, "experimental.handleExperimentalSettingsRequest.parse", null);
    return send(op, 400, {
      error: error instanceof Error ? error.message : "Invalid settings",
    });
  }
  const { before, after } = await writeExperimentalSettings(options.home, change);
  for (const key of Object.keys(NAMES) as (keyof ExperimentalSettings)[])
    if (before[key] !== after[key])
      await options.audit(
        "settings.experimental",
        `Set ${NAMES[key]} (experimental) from ${before[key] ? "on" : "off"} to ${after[key] ? "on" : "off"}`,
      );
  return listing();
}
