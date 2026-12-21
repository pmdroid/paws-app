import { statusApi, type Screen } from "./screen";

const api = statusApi();

const USER = ["account", "agent-accounts"];
const WORKSPACE = [
  "overview",
  "agents",
  "merging",
  "repositories",
  "closeout",
  "storage",
  "limits",
  "item-limits",
  "alerts",
  "telemetry",
  "issue-vms",
  "debug",
  "runner-vms",
  "brief",
  "integrations",
  "webhooks",
  "performance",
  "members",
  "audit",
  "experimental",
];

export default [
  ...USER.map((page) => ({ name: `settings-${page}`, path: `/settings/${page}`, api })),
  ...WORKSPACE.map((page) => ({ name: `workspace-${page}`, path: `/workspace/${page}`, api })),
] satisfies Screen[];
