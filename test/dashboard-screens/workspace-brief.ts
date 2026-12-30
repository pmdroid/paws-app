import { BRIEF_PLACEHOLDERS, defaultBriefTemplate } from "../../src/core";
import { statusApi, type Screen } from "./screen";

const path = "/workspace/brief";

const api = {
  ...statusApi(),
  "/api/settings/brief": {
    template: null,
    defaultTemplate: defaultBriefTemplate(),
    placeholders: BRIEF_PLACEHOLDERS,
  },
};

export default [
  { name: "workspace-brief", path, api, ready: "#brief-template" },
  {
    name: "workspace-brief-preview",
    path,
    api,
    ready: "#brief-template",
    act: async (page) => {
      const text =
        "Task brief\n\nIssue: ACME-12: Show the plan before work starts\n\nDescription (including acceptance criteria in the source body):\nPeople see the plan and approve it.";
      await page.route("**/api/settings/brief/preview", (route) =>
        route.fulfill({
          json: {
            total: text.length,
            sections: [
              { name: "Issue", characters: 46 },
              { name: "Description", characters: 98 },
            ],
            text,
          },
        }),
      );
      await page.locator('[name="brief-identifier"]').fill("ACME-12");
      await page.locator('#brief-preview-form button[type="submit"]').click();
      await page.locator("#brief-preview-form pre").scrollIntoViewIfNeeded();
    },
  },
] satisfies Screen[];
