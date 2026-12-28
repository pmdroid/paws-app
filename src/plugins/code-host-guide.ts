import type { PluginId } from "./api";
import type { CodeHostPlugin, HostRepositorySetup } from "./code-host-api";
import { pluginAddress } from "./plugin-host";

type SetupText = HostRepositorySetup["text"];

/* Invariant: What the dashboard's setup pages say about the running code host, and the only sites that they may open for it. */
export type CodeHostGuide = Readonly<{
  id: PluginId;
  label: string;
  hosts: readonly string[];
  permissionsUrl: string | null;
}> &
  Pick<SetupText, "app" | "steps">;

export function codeHostGuide(host: CodeHostPlugin | null): CodeHostGuide | undefined {
  if (!host?.repositorySetup) return undefined;
  const { definition, label, repositorySetup } = host;
  const { app, steps, permissionsUrl } = repositorySetup.text;
  const hosts = definition.hosts ?? [];
  return {
    id: `${definition.kind}:${definition.name}`,
    label,
    hosts,
    app,
    steps,
    permissionsUrl: pluginAddress(permissionsUrl, hosts),
  };
}
