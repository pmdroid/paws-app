import { loadSettings, type VmSizes } from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, sameToken } from "./handler";

export const MEMBER_VM_SETTINGS_PATH = "/api/settings/vm-sizes";

export type MemberVmSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
};

export async function handleMemberVmSettingsRequest(
  request: Request,
  options: MemberVmSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== MEMBER_VM_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Member VM settings are only available on the local Paws origin" }, 403);
  const listing = async () => {
    let settings: VmSizes | undefined;
    try {
      settings = loadSettings(options.home).vmSizes;
    } catch (error) {
      journalCaught(error, "member-vm.handleMemberVmSettingsRequest.read", null);
      return json({ error: "Member VM settings could not be read" }, 503);
    }
    return json({
      provider: settings?.provider,
      offProviders: settings?.offProviders,
    });
  };
  if (request.method === "GET") return listing();
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can update member VM settings." }, 403);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  return listing();
}
