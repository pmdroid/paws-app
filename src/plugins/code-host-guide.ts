import type { PluginId } from "./api";
import type { CodeHostPlugin, HostRepositorySetup } from "./code-host-api";
import { pluginAddress } from "./plugin-host";

type SetupText = HostRepositorySetup["text"];

type RunningHost = Readonly<{ id: PluginId; label: string; hosts: readonly string[] }>;

/* Invariant: What the dashboard's setup pages say about the code host, and the only sites that they may open for it. */
export type CodeHostSetupGuide = RunningHost &
  Readonly<{ permissionsUrl: string | null }> &
  Pick<SetupText, "app" | "steps">;

/* Invariant: The running code host, for every page that names it. Without `app`, an admin can't choose its repositories in Paws. */
export type CodeHostGuide = CodeHostSetupGuide | (RunningHost & Readonly<{ app?: undefined }>);

export function codeHostGuide(host: CodeHostPlugin | null): CodeHostGuide | undefined {
  if (!host) return undefined;
  const { definition, label, repositorySetup } = host;
  const hosts = definition.hosts ?? [];
  const running: RunningHost = { id: `${definition.kind}:${definition.name}`, label, hosts };
  if (!repositorySetup) return running;
  const { app, steps, permissionsUrl } = repositorySetup.text;
  return { ...running, app, steps, permissionsUrl: pluginAddress(permissionsUrl, hosts) };
}
