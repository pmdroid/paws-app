import { statusApi, type Screen } from "./screen";

const api = {
  ...statusApi(),
  "/api/settings/agents": {
    defaults: {
      implementer: { agent: "claude", model: "claude-opus-4-8", effort: "high" },
      reviewer: { agent: "codex", model: "gpt-5.5", effort: "high" },
    },
    queue: { startTimeoutHours: 24, maxRunningPerOwner: 4 },
  },
  "/api/settings/time-limits": {
    configured: true,
    default: { implementationMinutes: 240 },
    unset: { implementationMinutes: 180 },
  },
};
const ready = "#time-default-implementation";

export default [
  { name: "workspace-limits", path: "/workspace/limits", api, ready },
  {
    name: "workspace-limits-problem",
    path: "/workspace/limits",
    api,
    ready,
    async act(page) {
      await page.locator("#time-default-implementation-unlimited").check({ force: true });
      await page.locator("#queue-start-timeout").fill("900");
      await page.locator("#limits-save").click();
    },
  },
  {
    name: "workspace-limits-load-error",
    path: "/workspace/limits",
    api,
    ready,
    async act(page) {
      await page.route("**/api/settings/agents", (route) =>
        route.fulfill({ status: 503, json: { error: "Settings could not be read" } }),
      );
      await page.reload();
      await page.locator('#limit-settings [role="alert"]').first().waitFor();
    },
  },
] satisfies Screen[];
