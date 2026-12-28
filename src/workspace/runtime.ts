import { createWorkspaceAccess, type WorkspaceAccessOptions } from "./access";

export function startWorkspaceAccess(
  options: Omit<WorkspaceAccessOptions, "installedOrganization" | "local">,
) {
  const access = createWorkspaceAccess({ ...options, installedOrganization: null });
  return { access: Promise.resolve(access), stop: access.stop };
}
