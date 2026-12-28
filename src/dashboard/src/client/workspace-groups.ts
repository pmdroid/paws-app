import type { WorkspacePage } from "./settings-pages";

type Destination = Exclude<WorkspacePage, "overview">;

export const workspaceGroups: readonly (readonly [string, readonly Destination[]])[] = [
  ["Services and access", ["integrations", "webhooks", "members", "required-accounts", "audit"]],
  ["Agents and work", ["brief", "merging", "limits", "item-limits", "helpers"]],
  ["Virtual machines", ["issue-vms", "runner-vms"]],
  ["System", ["storage", "telemetry", "alerts", "performance", "plugins", "experimental", "debug"]],
];
