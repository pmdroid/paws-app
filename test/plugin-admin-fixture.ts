import { createFakeGitReader } from "../src/closeout-spec";
import { replaceWorkspaceRepositories } from "../src/db";
import { pluginSettings } from "../src/loop";
import { definePlugin, type PluginInstallation } from "../src/plugins";
import { readMirrorRepositoryConfig } from "../src/repository-config";
import { startDashboardFixture } from "./dashboard-fixture";
import { fakeVmProvider } from "./fake-vm-provider";

export async function pluginFixture(enabled = true) {
  const fake = fakeVmProvider();
  const definition = definePlugin({
    ...fake.plugin.definition,
    configuration: {
      schemaVersion: 1,
      defaults: { allow: true, count: 2, region: "eu" },
      repoOverrideKeys: ["count"],
      secretSlots: [{ id: "access", credentialKind: "api-key" }],
    },
    configSchema: {
      type: "object",
      properties: {
        allow: { type: "boolean", title: "Make new VMs here" },
        count: { type: "integer", minimum: 1 },
        region: { type: "string", enum: ["eu", "us"] },
      },
      additionalProperties: false,
    },
  });
  const installations: PluginInstallation[] = [{ definition }];
  const repositories = new Set<string>();
  const site = await startDashboardFixture({
    agentSettings: true,
    initialSettings: "[experimental]\nplugin_system = " + enabled + "\n",
    plugins: (db, home) => ({
      loaded: enabled,
      installations,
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
      forWorkspace: (id) => pluginSettings(db, home, async () => id, { installations }),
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
    readRepositoryConfig: () =>
      readMirrorRepositoryConfig(
        "fixture",
        createFakeGitReader({
          ".agents/paws.yaml": "version: 1\nplugins:\n  vm-provider:fake:\n    count: 4\n",
        }),
      ),
  });
  await replaceWorkspaceRepositories(site.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/web", teamId: "team" }],
    now: Date.now(),
  });
  return { ...site, driver: fake.driver, installations };
}
