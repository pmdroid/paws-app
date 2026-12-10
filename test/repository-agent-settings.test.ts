import { expect, test } from "bun:test";
import { parseRepositoryConfig, resolveRepositorySettings } from "../src/repository-config";
import { startDashboardFixture } from "./dashboard-fixture";

test("paws-app configures its implementer and reviewer", async () => {
  const yaml = await Bun.file(new URL("../.agents/paws.yaml", import.meta.url)).text();
  const config = parseRepositoryConfig(yaml);

  expect(config.error).toBeUndefined();
  expect(config.agents).toEqual({
    implementer: { agent: "claude", model: "claude-opus-5-5", effort: "medium" },
    reviewer: { agent: "claude", model: "claude-sonnet-5-5", effort: "medium" },
  });
});

test("a repository without an agents section has no repository reviewer", () => {
  const file = parseRepositoryConfig("version: 1\nrulecheck: { mode: enforce }");
  expect(resolveRepositorySettings(file).agents).toEqual({ reviewer: null });
});

test("agents.google_ai_plan accepts only a boolean", () => {
  const file = parseRepositoryConfig("version: 1\nagents: { google_ai_plan: false }");
  expect(file).toEqual({ vm: { packages: [] }, agents: { google_ai_plan: false } });
  expect(parseRepositoryConfig("version: 1\nagents: { google_ai_plan: no }").error).toBe(
    "`.agents/paws.yaml` is invalid: /agents/google_ai_plan must be boolean",
  );
});

test("repository agent settings GET and PUT return the server's 404 for an admin", async () => {
  const fixture = await startDashboardFixture({
    readRepositoryConfig: async () => parseRepositoryConfig("version: 1"),
  });
  try {
    const url = `${fixture.origin}/api/settings/repository-agents?repository=acme/widgets`;
    for (const method of ["GET", "PUT"]) {
      const response = await fetch(url, {
        method,
        headers: {
          cookie: fixture.adminCookie,
          origin: fixture.origin,
          "x-paws-csrf": fixture.adminCsrfToken,
        },
      });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("not found");
    }
  } finally {
    await fixture.close();
  }
});
