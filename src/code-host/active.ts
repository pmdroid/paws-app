import { createPluginRegistry, type CodeHostPlugin } from "../plugins";

/* Invariant: The whole Paws has one code host, or none. Two would leave it open which one a repository belongs to. */
export function activeCodeHost(plugins: readonly CodeHostPlugin[]): CodeHostPlugin | null {
  createPluginRegistry(plugins);
  if (plugins.length > 1)
    throw new Error(
      `Paws can use one code host, not ${plugins.map(({ definition }) => definition.name).join(" and ")}.`,
    );
  return plugins[0] ?? null;
}
