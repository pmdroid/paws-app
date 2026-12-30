import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type EventSource,
} from "../../../src/plugins/api";
const values = z.strictObject({
  start: z
    .enum(["propose", "start"])
    .default("propose")
    .meta({ title: "Start", repoOverride: true }),
  checks: z.array(z.string()).max(50).default([]).meta({ title: "Checks", repoOverride: true }),
  max_per_day: z.int().min(1).max(20).default(3).meta({ title: "Max per day" }),
  start_as: z.string().min(1).meta({ title: "Start as" }),
});
const definition = definePlugin({
  kind: "event-source",
  name: "ci-main",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values }),
});
export default function plugin(): EventSource {
  return {
    definition,
    repositoryEvent: "ci_main_failed",
    async codeHostEvent(context, event, facts) {
      if (event.kind !== "checks" || event.commit !== facts.defaultBranchHead) return [];
      const { checks = [] } = (await context.settings()) as Partial<z.output<typeof values>>;
      const failed = (facts.checks ?? []).filter(
        (c) => c.state === "failed" && !c.cancelled && (!checks.length || checks.includes(c.name)),
      );
      if (!failed.length) return [];
      const names = [...new Set(failed.map((c) => c.name))].sort();
      return [
        {
          source: "event-source:ci-main",
          fingerprint: JSON.stringify([event.repository, names]),
          occurredAtMs: context.now(),
          title: `Fix ${names.join(", ")} failing on ${facts.defaultBranch}`.slice(0, 180),
          brief: `These checks failed on ${facts.defaultBranch} at ${event.commit}: ${names.join(", ")}.`,
          repository: event.repository,
          severity: "high",
          links: failed.flatMap((c) => (c.url ? [{ label: c.name, url: c.url }] : [])),
        },
      ];
    },
  };
}
