import type { IssueSourceContext } from "../plugins";
import type { LinearSource } from "./source";

/** The instance names a Linear install takes: `linear`, or `linear-` and a suffix. */
export function isLinearSourceInstance(instance: string): boolean {
  return instance === "linear" || instance.startsWith("linear-");
}

/**
 * The Linear plugin as Paws loads it whenever Linear is connected. A workspace that is not on
 * the plugin path gets nothing from its catch-up read, so the old path stays the only one that
 * starts work and posts to Linear. The read keeps its position; switching copies the old path's
 * cursor into it again, so the plugin carries on from where the old path is.
 */
export function gateLinearSource(
  source: LinearSource,
  onPluginPath: (workspaceId: string) => Promise<boolean>,
): LinearSource {
  return {
    ...source,
    provider(context: IssueSourceContext) {
      const provider = source.provider(context);
      return {
        ...provider,
        async poll(cursor, options) {
          if (!(await onPluginPath(context.install.workspaceId))) return { events: [], cursor };
          return provider.poll(cursor, options);
        },
      };
    },
  };
}
