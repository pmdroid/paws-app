import type { InstalledPlugins } from "../src/plugin-packages/startup";

export const noPlugins: InstalledPlugins = {
  off: false,
  issueSources: [],
  agentProviders: [],
  vmProviders: [],
  exporters: [],
  stages: [],
  starts: new Map(),
  leaving: new Set(),
  onChange: () => {},
  sync: async () => false,
};
