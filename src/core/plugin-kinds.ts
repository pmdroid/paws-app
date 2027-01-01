export const PLUGIN_KINDS = [
  "stage",
  "vm-provider",
  "network",
  "issue-provider",
  "agent-provider",
  "code-host",
  "connected-app",
  "language",
  "exporter",
  "agent-tool",
  "secrets-provider",
  "inference-provider",
  "model-catalog",
  "extension",
] as const;
export type PluginKind = (typeof PLUGIN_KINDS)[number];
