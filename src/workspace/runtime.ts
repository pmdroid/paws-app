import { createWorkspaceAccess, type WorkspaceAccessOptions } from "./access";

export function startWorkspaceAccess(options: Omit<WorkspaceAccessOptions, "local">) {
  const access = createWorkspaceAccess(options);
  return { access: Promise.resolve(access), stop: access.stop };
}
