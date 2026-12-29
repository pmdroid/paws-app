import { statusApi, type Screen } from "./screen";

const api = {
  ...statusApi(),
  "/api/settings/experimental": {
    prLabelTool: true,
    pullRequestArtifacts: false,
    notebookFlush: false,
  },
  "/api/settings/doctor": {
    checks: [
      { name: "database", ok: true, detail: "reachable" },
      { name: "github-app", label: "GitHub App", ok: true, detail: "installed on acme" },
      {
        name: "github-webhook",
        label: "GitHub webhook",
        ok: false,
        detail: "no signed GitHub webhook delivery has arrived",
        fix: "Enable the GitHub App webhook.",
      },
    ],
  },
};

export default [
  { name: "workspace-overview", path: "/workspace/overview", api },
  {
    name: "workspace-overview-search",
    path: "/workspace/overview",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/settings/plugins": {
        admin: true,
        entries: [
          {
            id: "vm-provider:harbor",
            label: "Harbor Cloud",
            schema: { properties: { image: { title: "Machine image" } } },
          },
        ],
      },
    },
    async act(page) {
      await page.locator("#workspace-query").fill("machine");
      await page.locator("[data-overview-plugins]").waitFor();
    },
  },
  {
    name: "workspace-overview-more",
    path: "/workspace/overview",
    api,
    act: async (page) =>
      await page.locator('[data-overview-link="experimental"]').scrollIntoViewIfNeeded(),
  },
  {
    name: "workspace-overview-checked",
    path: "/workspace/health",
    api,
    act: async (page) => {
      await page.locator('a[href="/dashboard/workspace/overview"]:visible').first().click();
      await page.locator('[data-overview-link="health"]').waitFor();
      await page.keyboard.press("j");
      await page.keyboard.press("j");
    },
  },
] satisfies Screen[];
