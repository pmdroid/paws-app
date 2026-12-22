import { statusApi, type Screen } from "./screen";

const api = {
  ...statusApi(),
  "/api/settings/experimental": {
    prLabelTool: true,
    linkedPullRequests: true,
    pullRequestArtifacts: false,
    pluginSystem: false,
  },
  "/api/settings/doctor": {
    checks: [
      { name: "database", ok: true, detail: "reachable" },
      { name: "github-app", ok: true, detail: "installed on acme" },
      {
        name: "github-webhook",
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
    name: "workspace-overview-more",
    path: "/workspace/overview",
    api,
    act: async (page) =>
      await page.locator('[data-overview-link="debug"]').scrollIntoViewIfNeeded(),
  },
  {
    // The Integrations page runs the prerequisite checks; the overview shows their result after it.
    name: "workspace-overview-checked",
    path: "/workspace/integrations",
    api,
    act: async (page) => {
      await page.locator('a[href="/dashboard/workspace/overview"]').first().click();
      await page.locator('[data-overview-link="integrations"]').waitFor();
      await page.keyboard.press("j");
      await page.keyboard.press("j");
    },
  },
] satisfies Screen[];
