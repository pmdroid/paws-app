import type { WorkspacePage } from "./settings-pages";

type Destination = Exclude<WorkspacePage, "overview">;

export const workspaceGroups: readonly (readonly [string, readonly Destination[]])[] = [
  ["People", ["members", "required-accounts", "audit"]],
  ["Plugins", ["plugins", "integrations"]],
  ["Work", ["brief", "merging", "limits", "item-limits", "helpers"]],
  ["Machines", ["virtual-machines", "runner-vms"]],
  ["System", ["health", "storage", "alerts", "webhooks", "telemetry", "experimental"]],
];
