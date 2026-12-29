import type { Page } from "@playwright/test";
import { statusApi, type Screen } from "./screen";

const EXPERIMENTAL = "/api/settings/experimental";
const path = "/workspace/experimental";
const flags = {
  prLabelTool: true,
  pullRequestArtifacts: false,
  notebookFlush: false,
};
const api = { ...statusApi(), [EXPERIMENTAL]: flags };

const answerSave = (page: Page, status: number, json: unknown) =>
  page.route(`**${EXPERIMENTAL}`, (route) => route.fulfill({ status, json }));

export default [
  { name: "workspace-experimental", path, api, ready: "#experimental-pull-request-artifacts" },
  {
    name: "workspace-experimental-saved",
    path,
    api,
    ready: "#experimental-pull-request-artifacts",
    act: async (page) => {
      await answerSave(page, 200, { ...flags, pullRequestArtifacts: true });
      await page
        .locator("label.ds-choice", { hasText: "Publish the Closeout report as an artifact" })
        .click();
      await page.locator('#experimental-settings [role="status"]', { hasText: "Saved" }).waitFor();
    },
  },
  {
    name: "workspace-experimental-failed",
    path,
    api,
    ready: "#experimental-pull-request-artifacts",
    act: async (page) => {
      await answerSave(page, 500, { error: "The setting was not saved. Try again." });
      await page
        .locator("label.ds-choice", { hasText: "Publish the Closeout report as an artifact" })
        .click();
      await page.locator('#experimental-settings [role="alert"]').waitFor();
    },
  },
  {
    name: "workspace-experimental-member",
    path,
    api: {
      ...api,
      "/api/auth/session": {
        role: "member",
        workspaceId: "workspace",
        userId: "member",
        csrfToken: "",
        user: { name: "Jonas Berg", email: "jonas@example.com" },
        workspaces: [{ id: "workspace", name: "Acme" }],
      },
    },
    ready: "#experimental-admin",
  },
] satisfies Screen[];
