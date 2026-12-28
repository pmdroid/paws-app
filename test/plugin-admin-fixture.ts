import { replaceWorkspaceRepositories } from "../src/db";
import { pluginSettings } from "../src/loop";
import { definePlugin, type PluginInstallation } from "../src/plugins";
import type { PluginAdministration } from "../src/settings";
import { startDashboardFixture } from "./dashboard-fixture";
import { fakeVmProvider } from "./fake-vm-provider";

export async function pluginFixture(packages?: PluginAdministration["packages"]) {
  const fake = fakeVmProvider();
  const definition = definePlugin({
    ...fake.plugin.definition,
    settings: {
      schemaVersion: 1,
      scope: "workspace",
      schema: {
        type: "object",
        properties: {
          allow: { type: "boolean", title: "Make new VMs here" },
          count: { type: "integer", minimum: 1 },
          region: { type: "string", enum: ["eu", "us"] },
        },
        additionalProperties: false,
      },
      defaults: { allow: true, count: 2, region: "eu" },
      repoOverrideKeys: ["count"],
      secrets: [
        ...fake.plugin.definition.settings.secrets,
        { id: "access", credentialKind: "api-key", label: "Access key" },
      ],
    },
  });
  const installations: PluginInstallation[] = [{ definition }];
  const repositories = new Set<string>();
  const site = await startDashboardFixture({
    agentSettings: true,
    plugins: (db) => ({
      installations,
      packages,
      githubIssues: {
        async enabled() {
          return [...repositories];
        },
        async toggle(_workspace, repository, selected) {
          if (selected) repositories.add(repository);
          else repositories.delete(repository);
          return true;
        },
      },
      forWorkspace: (id, stopped = []) =>
        pluginSettings(db, async () => id, { installations: [...installations, ...stopped] }),
      checks: new Map([
        [
          "vm-provider:fake",
          async (_workspace, _signal, bindings) => {
            const { state, facts } = await fake.check();
            return {
              state,
              facts: [...facts, { name: "echo", text: bindings.get("access") ?? "missing" }],
            };
          },
        ],
      ]),
    }),
    readRepositoryConfig: () => {
      throw new Error("the plugin pages read no repository files");
    },
  });
  await replaceWorkspaceRepositories(site.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/web", teamId: "team" }],
    now: Date.now(),
  });
  return { ...site, driver: fake.driver, installations };
}
