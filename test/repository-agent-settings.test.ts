import { expect, test } from "bun:test";
import { parseRepositoryConfig, resolveRepositorySettings } from "../src/repository-config";
import { startDashboardFixture } from "./dashboard-fixture";

test("a repository without an agents section has no repository agent limits", () => {
  const file = parseRepositoryConfig("version: 1\nrulecheck: { mode: enforce }");
  expect(resolveRepositorySettings(file).agents).toEqual({
    allowedAgents: null,
    allowedModels: null,
    maxEffort: null,
    reviewer: null,
  });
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
