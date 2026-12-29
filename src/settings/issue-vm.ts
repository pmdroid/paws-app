import { send, readBody } from "../http-contract";
import { JsonBodyError } from "../webhook-body";
import { vmLimitContracts as routes } from "./http-contracts";
import {
  issueVmSettings,
  loadSettings,
  writeIssueVmSettings,
  type StoredIssueVmSettings,
} from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { localRequest, sameToken } from "./handler";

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
  const op = request.method === "PUT" ? routes.saveLimits : routes.limits;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, {
      error: "Issue VM settings are only available on the local Paws origin",
    });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can see and change issue VM limits." });
  const listing = () => {
    try {
      return send(op, 200, limits(issueVmSettings(loadSettings(options.home).issueVm)));
    } catch (error) {
      journalCaught(error, "issue-vm.handleIssueVmSettingsRequest.read", null);
      return send(op, 503, { error: "Issue VM settings could not be read" });
    }
  };
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return send(op, 405, { error: "Method not allowed" });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let settings: StoredIssueVmSettings;
  try {
    settings = await readBody(routes.saveLimits, request, 128 * 1024);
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
    journalCaught(error, "issue-vm.handleIssueVmSettingsRequest.parse", null);
    return send(op, 400, {
      error: error instanceof Error ? error.message : "Invalid issue VM settings",
    });
  }
  await writeIssueVmSettings(options.home, settings);
  const resolved = issueVmSettings(settings);
  await options.audit(
    "settings.issue_vm",
    `Set issue VM limits: ${resolved.perMember} per member, ${resolved.workspaceMax} in the workspace, deleted after ${resolved.deleteAfterHours} hour${resolved.deleteAfterHours === 1 ? "" : "s"} asleep`,
  );
  return listing();
}

function limits({ perMember, workspaceMax, deleteAfterHours }: ReturnType<typeof issueVmSettings>) {
  return { perMember, workspaceMax, deleteAfterHours };
}
