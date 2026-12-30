import type { WorkspacePage } from "./settings-pages";

type Destination = Exclude<WorkspacePage, "overview">;

export const workspaceGroups: readonly (readonly [string, readonly Destination[]])[] = [
  ["Services and access", ["onboarding", "webhooks", "members", "required-accounts", "audit"]],
  ["Work", ["limits", "item-limits", "merging", "brief", "helpers"]],
  ["System", ["virtual-machines", "plugins", "storage", "alerts", "health", "experimental"]],
];
export function workspaceSection(page: WorkspacePage): WorkspacePage {
  if (page === "merging" || page === "item-limits") return "limits";
  if (page === "helpers") return "brief";
  if (page === "alerts" || page === "experimental") return "health";
  return page;
}
export function workspaceLabel(page: WorkspacePage, fallback: string) {
  switch (page) {
    case "overview":
      return "Workspace settings";
    case "limits":
      return "Queue & approvals";
    case "brief":
      return "Instructions & tools";
    case "health":
      return "Operations";
    case "virtual-machines":
      return "Machines";
    default:
      return fallback;
  }
}
export function availableLocally(page: WorkspacePage) {
  return !["members", "webhooks", "required-accounts", "alerts"].includes(page);
}
