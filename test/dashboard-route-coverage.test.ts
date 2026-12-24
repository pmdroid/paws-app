import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ALIAS_KINDS } from "../src/dashboard/src/aliases";
import { matchRoute, routePath } from "../src/dashboard/src/client/route";
import {
  SETTINGS_PAGES,
  WORKSPACE_PAGES,
  settingsPageRoute,
} from "../src/dashboard/src/client/settings-pages";
import { startDashboardFixture, type DashboardFixture } from "./dashboard-fixture";
import {
  DASHBOARD_ROUTES,
  htmlEntrypoints,
  normalizeRoute,
  routeHeads,
  routeMatches,
  sourceRoutes,
  type RouteEntry,
} from "./dashboard-routes";

const ROOT = join(import.meta.dir, "..");
const http = DASHBOARD_ROUTES.filter((entry) => entry.surface === "http");
const pages = DASHBOARD_ROUTES.filter(
  (entry) => entry.surface === "spa" || entry.surface === "settings",
);
const sample = (pattern: string) => pattern.replace(/:[a-z]+/g, "PAS-1");
const head = (pattern: string) => pattern.split("/")[1] ?? "";

describe("dashboard route coverage", () => {
  test("every route the source names maps to an entry", () => {
    const unmapped = sourceRoutes(ROOT)
      .filter(
        ({ file, path }) =>
          file !== "src/server/hoot-integration.ts" || path !== "/auth/paws/callback",
      )
      .filter(
        (route) =>
          !http.some(
            (entry) =>
              routeMatches(entry.pattern, route.path) ||
              (typeof entry.via === "string" && routeMatches(entry.via, route.path)),
          ),
      )
      .map((route) => `${route.path} (${route.file})`);
    expect(unmapped).toEqual([]);
  });

  test("every HTTP entry still has a source registration", () => {
    const found = sourceRoutes(ROOT).map((route) => route.path);
    const stale = http
      .filter((entry) => entry.via !== null)
      .filter((entry) => !found.some((path) => routeMatches(entry.via ?? entry.pattern, path)))
      .map((entry) => `${entry.method} ${entry.pattern}`);
    expect(stale).toEqual([]);
  });

  test("entries are unique and name an owner", () => {
    const keys = DASHBOARD_ROUTES.map(
      (entry) => `${entry.surface} ${entry.method} ${entry.pattern}`,
    );
    expect(keys.length).toBe(new Set(keys).size);
    for (const entry of DASHBOARD_ROUTES) expect(entry.owner).toMatch(/^(PAS-\d+|src\/[a-z-]+)$/);
  });

  test("SPA heads match matchRoute and each entry opens its view", () => {
    const heads = [...routeHeads(ROOT), ...ALIAS_KINDS].sort();
    const mapped = [...new Set(pages.map((entry) => head(entry.pattern)))].sort();
    expect(mapped).toEqual(heads);
    for (const entry of pages)
      expect([entry.pattern, matchRoute(sample(entry.pattern))?.view]).toEqual([
        entry.pattern,
        entry.view,
      ]);
  });

  test("settings entries are the settings registry", () => {
    const entries = DASHBOARD_ROUTES.filter((entry) => entry.surface === "settings");
    const mapped = entries
      .filter((entry) => entry.disposition !== "alias")
      .map((entry) => entry.pattern);
    expect(mapped).toEqual(SETTINGS_PAGES.map((page) => routePath(settingsPageRoute(page.id))));
    const moved = entries
      .filter((entry) => entry.disposition === "alias")
      .map((entry) => entry.pattern);
    expect(moved).toEqual(WORKSPACE_PAGES.map((page) => `/settings/${page.id}`));
  });

  test("HTML entrypoints are mapped", () => {
    const mapped = DASHBOARD_ROUTES.filter((entry) => entry.surface === "html")
      .map((entry) => entry.pattern)
      .sort();
    expect(mapped).toEqual(htmlEntrypoints(ROOT));
  });

  test("source paths normalize to their route shape", () => {
    expect(normalizeRoute("/api/runners/${encodeURIComponent(id)}/policy")).toBe(
      "/api/runners/:param/policy",
    );
    expect(normalizeRoute("\\/api\\/runners\\/([0-9A-Z]{26})\\/status$")).toBe(
      "/api/runners/:param/status",
    );
    expect(normalizeRoute("/api/workspaces/audit${append}")).toBe("/api/workspaces/audit");
    expect(normalizeRoute("/onboard/[A-Za-z0-9]{26}")).toBe("/onboard/:param");
    expect(normalizeRoute("/api/closeout-artifact?${params}")).toBe("/api/closeout-artifact");
  });
});

describe("dashboard routes on the production server", () => {
  let fixture: DashboardFixture;
  beforeAll(async () => {
    fixture = await startDashboardFixture({
      agentSettings: true,
      initialSettings: "[experimental]\nconnections = true\nslack_agent = true\n",
      readRepositoryVm: async () => ({ packages: [] }),
    });
  });
  afterAll(async () => {
    await fixture.close();
  });

  const request = (method: string, path: string, headers: Record<string, string> = {}) =>
    fetch(`${fixture.origin}${fixture.fill(path)}`, {
      method: method === "*" ? "GET" : method.split(" ")[0],
      redirect: "manual",
      headers,
    });

  const anonymousMismatches = async (entries: RouteEntry[]) => {
    const mismatches: string[] = [];
    for (const entry of entries) {
      if (entry.unprobed !== undefined) continue;
      const path =
        entry.sample ?? (entry.disposition === "removed" ? undefined : sample(entry.pattern));
      if (path === undefined) continue;
      const response = await request(entry.method, path);
      await response.body?.cancel();
      if (response.status !== (entry.anonymous ?? 401))
        mismatches.push(`${entry.method} ${path} ${response.status}`);
    }
    return mismatches;
  };

  test("anonymous requests answer each entry's status", async () => {
    expect(await anonymousMismatches(http)).toEqual([]);
  });

  test.each([
    "repository-vm",
    "repository-rules",
    "repository-descriptions",
    "mcp-servers",
    "mcp-servers/sentry/connection",
    "datadog",
    "datadog/test",
    "connections",
    "connections/01M9PMDF0GH5QVAHTMZNWFT83S",
    "connections/installations/linear",
    "connections/installations/github",
    "aws",
    "aws/setup",
    "aws/01M9PMDF0GH5QVAHTMZNWFT83S",
  ])("the removed %s route returns 404", async (route) => {
    for (const method of ["GET", "PUT", "POST", "DELETE"]) {
      const response = await request(method, `/api/settings/${route}`, {
        cookie: fixture.adminCookie,
        origin: fixture.origin,
        "x-paws-csrf": fixture.adminCsrfToken,
      });
      await response.body?.cancel();
      expect(response.status).toBe(404);
    }
  });

  test.each([
    ["POST", "/api/runners/01M9PMDF0GH5QVAHTMZNWFT83S/sessions/run-1/move"],
    ["POST", "/api/runners/01M9PMDF0GH5QVAHTMZNWFT83S/sessions/move"],
    ["GET", "/api/workspaces/sentry"],
    ["POST", "/api/workspaces/sentry/install"],
    ["POST", "/api/workspaces/sentry/service-account"],
    ["PUT", "/api/workspaces/sentry/01M9PMDF0GH5QVAHTMZNWFT83S/projects"],
    ["GET", "/oauth/sentry/callback"],
    ["POST", "/webhooks/sentry"],
  ])("the removed route %s %s returns 404", async (method, route) => {
    const response = await request(method, route, {
      cookie: fixture.adminCookie,
      origin: fixture.origin,
      "x-paws-csrf": fixture.adminCsrfToken,
    });
    await response.body?.cancel();
    expect(response.status).toBe(404);
  });

  test("the read-only runner packages endpoint rejects an admin PUT without a write token", async () => {
    const response = await request("PUT", "/api/settings/runner-packages?runner=box", {
      cookie: fixture.adminCookie,
    });
    expect(response.status).toBe(405);
    await response.body?.cancel();
  });

  test("a route answering anonymous requests without a declaration fails", async () => {
    const open = http.find((entry) => entry.pattern === "/health")!;
    const { anonymous: _, publicReason: __, ...undeclared } = open;
    expect(await anonymousMismatches([undeclared])).toEqual(["GET /health 200"]);
  });

  test("every anonymous declaration says why it is public", () => {
    const unexplained = http
      .filter((entry) => entry.anonymous !== undefined && !entry.publicReason?.trim())
      .map((entry) => `${entry.method} ${entry.pattern}`);
    expect(unexplained).toEqual([]);
  });

  test("a member's requests answer each entry's status", async () => {
    const observed: string[] = [];
    const expected: string[] = [];
    for (const entry of http) {
      if (entry.sample === undefined || entry.member === undefined) continue;
      const response = await request(entry.method, entry.sample, { cookie: fixture.cookie });
      observed.push(`${entry.method} ${entry.sample} ${response.status}`);
      expected.push(`${entry.method} ${entry.sample} ${entry.member}`);
    }
    expect(observed).toEqual(expected);
  });
});
