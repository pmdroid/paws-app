import type { Page } from "@playwright/test";
import { BRIEF_PLACEHOLDERS, defaultBriefTemplate } from "../../src/core";
import { bundledAgents } from "../installed-agents-fixture";
import { statusApi, type Screen } from "./screen";

const path = "/workspace/brief";
const agents = ["claude", "codex"];

const api = {
  ...statusApi(),
  "/api/settings/brief": {
    template: null,
    defaultTemplate: defaultBriefTemplate(),
    placeholders: BRIEF_PLACEHOLDERS,
  },
  "/api/settings/hooks": {
    limit: 20,
    events: [
      { id: "after_edit", label: "After a file edit" },
      { id: "before_shell", label: "Before a shell command" },
      { id: "before_tool", label: "Before a tool call" },
      { id: "stop", label: "When the agent stops" },
      { id: "session_start", label: "When a session starts" },
    ],
    hooks: [
      {
        id: "hook_fmt",
        event: "after_edit",
        matcher: null,
        command: "bun run fmt",
        timeoutSeconds: 60,
        agents,
      },
      {
        id: "hook_guard",
        event: "before_shell",
        matcher: null,
        command: "./scripts/check-command.sh --strict",
        timeoutSeconds: 10,
        agents: ["claude", "codex"],
      },
    ],
  },
};

const scrollToEnd = (page: Page, selector: string) =>
  page.locator(selector).evaluate((node) => {
    const element = node as unknown as { scrollIntoView(options: { block: string }): void };
    element.scrollIntoView({ block: "end" });
  });
const bottom = (page: Page) => scrollToEnd(page, "#hook-settings");

export default [
  { name: "workspace-brief", path, api, ready: "#brief-template" },
  {
    name: "workspace-brief-lists",
    path: path + "?tab=hooks",
    api,
    ready: "#hook-add",
    act: bottom,
  },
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
  {
    name: "workspace-brief-add-hook",
    path: path + "?tab=hooks",
    api,
    ready: "#hook-add",
    act: async (page) => {
      await page.locator("#hook-add > summary").click();
      await bottom(page);
    },
  },
  {
    name: "workspace-brief-agent-missing",
    path: path + "?tab=hooks",
    widths: [1440, 390],
    api: { ...api, "/api/agents": { admin: true, agents: bundledAgents.slice(0, 1) } },
    ready: "#hook-add",
    act: async (page) => {
      await page.locator("#hook-add > summary").click();
      await bottom(page);
    },
  },
  {
    name: "workspace-brief-no-agent",
    path: path + "?tab=hooks",
    widths: [1440, 390],
    api: { ...api, "/api/agents": { admin: true, agents: [] } },
    ready: "#hook-settings",
    act: bottom,
  },
] satisfies Screen[];
