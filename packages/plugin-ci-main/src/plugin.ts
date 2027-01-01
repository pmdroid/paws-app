import { z } from "zod";
import { extension, PLUGIN_API_VERSION, pluginSettings } from "../../../src/plugins/api";

const values = z.strictObject({
  start: z
    .enum(["propose", "start"])
    .default("propose")
    .meta({ title: "Start", repoOverride: true }),
  checks: z.array(z.string()).max(50).default([]).meta({ title: "Checks", repoOverride: true }),
  max_per_day: z.int().min(1).max(20).default(3).meta({ title: "Max per day" }),
  start_as: z.string().min(1).meta({ title: "Start as" }),
});

export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "ci-main",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.2.0",
      needs: ["signals"],
      settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values }),
      repositoryEvent: "ci_main_failed",
    },
    on: {
      "branch.checked": async (paws, { repository, branch, head, checks }) => {
        const watched = ((await paws.settings()) as Partial<z.output<typeof values>>).checks ?? [];
        const failed = checks.filter(
          ({ name, state, cancelled }) =>
            state === "failed" && !cancelled && (!watched.length || watched.includes(name)),
        );
        if (!failed.length) return;
        const names = [...new Set(failed.map(({ name }) => name))].sort();
        await paws.signals.report({
          repository,
          key: JSON.stringify([repository, names]),
          title: `Fix ${names.join(", ")} failing on ${branch}`.slice(0, 180),
          text: `These checks failed on ${branch} at ${head}: ${names.join(", ")}.`,
          links: failed.flatMap(({ name, url }) => (url ? [{ label: name, url }] : [])),
        });
      },
    },
  });
