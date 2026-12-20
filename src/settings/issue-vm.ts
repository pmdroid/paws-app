import {
  issueVmSettings,
  loadSettings,
  parseIssueVmSettings,
  patchIssueVmPluginOptions,
  writeIssueVmSettings,
  type StoredIssueVmSettings,
} from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const ISSUE_VM_SETTINGS_PATH = "/api/settings/issue-vm";

export type IssueVmSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
};

export async function handleIssueVmSettingsRequest(
  request: Request,
  options: IssueVmSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== ISSUE_VM_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Issue VM settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can see and change issue VM limits." }, 403);
  const listing = () => {
    try {
      return json(issueVmSettings(loadSettings(options.home).issueVm));
    } catch (error) {
      journalCaught(error, "issue-vm.handleIssueVmSettingsRequest.read", null);
      return json({ error: "Issue VM settings could not be read" }, 503);
    }
  };
  if (request.method === "GET") return listing();
  const patch = request.method === "PATCH";
  if (request.method !== "PUT" && !patch) return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let settings: StoredIssueVmSettings;
  try {
    const body = await readJson(request);
    settings = parseIssueVmSettings(body);
    if (
      patch &&
      (body === null ||
        typeof body !== "object" ||
        Object.keys(body).some((key) => key !== "exeDevImage" && key !== "exeDevStandalone") ||
        (settings.exeDevImage === undefined && settings.exeDevStandalone === undefined))
    )
      throw new Error("Send exeDevImage or exeDevStandalone to change plugin options.");
  } catch (error) {
    journalCaught(error, "issue-vm.handleIssueVmSettingsRequest.parse", null);
    return json(
      { error: error instanceof Error ? error.message : "Invalid issue VM settings" },
      400,
    );
  }
  if (patch) {
    await patchIssueVmPluginOptions(options.home, settings);
    await options.audit("settings.issue_vm", "Updated exe.dev VM plugin options");
    return listing();
  }
  await writeIssueVmSettings(options.home, settings);
  const resolved = issueVmSettings(settings);
  await options.audit(
    "settings.issue_vm",
    `Set issue VM limits: ${resolved.perMember} per member, ${resolved.workspaceMax} in the workspace, deleted after ${resolved.deleteAfterHours} hour${resolved.deleteAfterHours === 1 ? "" : "s"} asleep${settings.exeDevImage === undefined ? "" : `, exe.dev runner image ${settings.exeDevImage ? "enabled" : "disabled"}`}${settings.exeDevStandalone === undefined ? "" : `, standalone exe.dev issue VMs ${settings.exeDevStandalone ? "enabled" : "disabled"}`}`,
  );
  return listing();
}
