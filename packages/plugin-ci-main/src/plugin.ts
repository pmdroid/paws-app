import { definePlugin, PLUGIN_API_VERSION, type EventSource } from "../../../src/plugins/api";
const definition = definePlugin({
  kind: "event-source",
  name: "ci-main",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: {
    schemaVersion: 1,
    scope: "workspace",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["start_as"],
      properties: {
        start: { enum: ["propose", "start"] },
        checks: { type: "array", maxItems: 50, items: { type: "string" } },
        max_per_day: { type: "integer", minimum: 1, maximum: 20 },
        start_as: { type: "string", minLength: 1 },
      },
    },
    defaults: { start: "propose", checks: [], max_per_day: 3 },
    repoOverrideKeys: ["start", "checks"],
  },
});
export default function plugin(): EventSource {
  return {
    definition,
    async codeHostEvent(context, event, facts) {
      if (event.kind !== "checks" || event.commit !== facts.defaultBranchHead) return [];
      const { checks = [] } = (await context.settings()) as { checks?: string[] };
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
