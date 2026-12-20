import { loadSettings, type VmSizes } from "../config";
import { journalCaught } from "../journal";
import { json, localRequest } from "./handler";

export const MEMBER_VM_SETTINGS_PATH = "/api/settings/vm-sizes";

export type MemberVmSettingsOptions = {
  home: string;
  trustedOrigin?: string;
};

export async function handleMemberVmSettingsRequest(
  request: Request,
  options: MemberVmSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== MEMBER_VM_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Member VM settings are only available on the local Paws origin" }, 403);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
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
}
