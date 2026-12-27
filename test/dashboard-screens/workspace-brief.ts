import type { Page } from "@playwright/test";
import { BRIEF_PLACEHOLDERS, defaultBriefTemplate } from "../../src/core";
import { bundledAgents } from "../installed-agents-fixture";
import { statusApi, type Screen } from "./screen";

const path = "/workspace/brief";
const commit = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const agents = ["claude", "codex"];
const settled = { installing: [], outOfDate: [], failed: [] };
const pin = { sizeBytes: 4096, removedAt: null };

const api = {
  ...statusApi(),
  "/api/settings/brief": {
    template: null,
    defaultTemplate: defaultBriefTemplate(),
    placeholders: BRIEF_PLACEHOLDERS,
  },
  "/api/settings/skills": {
    limitBytes: 50 * 1024 * 1024,
    updates: { "review-guide": "f0e1d2c3b4a5968778695a4b3c2d1e0f12345678" },
    projectRoots: { projects: { "acme/app": { root: "/srv/app/skills" } } },
    skills: [
      {
        ...pin,
        name: "polish",
        source: { kind: "npm", package: "@acme/polish" },
        version: "2.4.1",
        sha256: "1f".repeat(32),
        agents,
      },
      {
        ...pin,
        name: "review-guide",
        source: {
          kind: "git",
          url: "https://github.com/acme/skills.git",
          ref: "main",
          subfolder: "skills/review-guide",
        },
        version: commit,
        sha256: "2e".repeat(32),
        agents: ["claude", "codex"],
      },
      {
        ...pin,
        name: "release-notes",
        source: { kind: "upload", folder: "release-notes" },
        version: "0123456789ab",
        sha256: "3d".repeat(32),
        agents: ["claude"],
      },
    ],
    rollouts: [
      { ...settled, name: "polish", total: 3, upToDate: 3 },
      { ...settled, name: "review-guide", total: 3, upToDate: 2, installing: ["build-02"] },
      { ...settled, name: "release-notes", total: 3, upToDate: 2, failed: ["build-03"] },
    ],
  },
  "/api/settings/hooks": {
    limit: 20,
    limitBytes: 50 * 1024 * 1024,
    skills: [{ name: "review-guide", agents: ["claude", "codex"] }],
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
        skill: null,
      },
      {
        id: "hook_guard",
        event: "before_shell",
        matcher: null,
        command: '"$PAWS_SKILL_DIR/hooks/check-command.sh" --strict',
        timeoutSeconds: 10,
        agents: ["claude", "codex"],
        skill: "review-guide",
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
  { name: "workspace-brief", path, api, ready: "#hook-add" },
  { name: "workspace-brief-lists", path, api, ready: "#hook-add", act: bottom },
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
    name: "workspace-brief-add-skill",
    path,
    api,
    ready: "#skill-add",
    act: async (page) => {
      await page.locator("#skill-roots > summary").click();
      await page.locator("#skill-add > summary").click();
      await scrollToEnd(page, "#skill-roots");
    },
  },
  {
    name: "workspace-brief-add-hook",
    path,
    api,
    ready: "#hook-add",
    act: async (page) => {
      await page.locator("#hook-add > summary").click();
      await bottom(page);
    },
  },
  {
    name: "workspace-brief-agent-missing",
    path,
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
    path,
    widths: [1440, 390],
    api: { ...api, "/api/agents": { admin: true, agents: [] } },
    ready: "#skill-roots",
    act: bottom,
  },
] satisfies Screen[];
