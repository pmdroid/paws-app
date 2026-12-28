import { expect, test } from "bun:test";
import { parseRepositoryConfig, resolveRepositorySettings } from "../src/repository-config";
import { startDashboardFixture } from "./dashboard-fixture";

test("a repository without an agents section has no repository reviewer", () => {
  const file = parseRepositoryConfig("version: 1\nrulecheck: { mode: enforce }");
  expect(resolveRepositorySettings(file).agents).toEqual({ reviewer: null });
});

test("the removed agents.google_ai_plan names its new place, whatever its value", () => {
  for (const value of ["true", "false", "no"])
    expect(parseRepositoryConfig(`version: 1\nagents: { google_ai_plan: ${value} }`).error).toBe(
      "`.agents/paws.yaml` is invalid: replace agents.google_ai_plan with plugins.agent-provider:opencode.googleAiPlan.",
    );
  const moved = parseRepositoryConfig(
    "version: 1\nplugins: { agent-provider:opencode: { googleAiPlan: false } }",
  );
  expect(moved).toEqual({ vm: { packages: [] } });
});

const rule = (extra = "") =>
  `    - { name: config-only, preset: small, paths: ["**/*.yaml"], max_files: 3, max_lines: 40${extra} }`;

const PRESET = "{ implementer: { agent: claude, model: haiku }, reviewer: { agent: codex } }";

const routing = (...rules: string[]) =>
  parseRepositoryConfig(
    [
      "version: 1",
      "agents:",
      `  presets: { small: ${PRESET}, Small Model: ${PRESET} }`,
      "  routing:",
      ...rules,
    ].join("\n"),
  );

test("agents.routing parses with camelCased keys and review defaulting to full", () => {
  const file = routing(
    rule(),
    `    - { name: infra, preset: Small Model, paths: ["terraform/**/*.tfvars"], max_files: 1, max_lines: 2000, review: security }`,
  );
  expect(file).toMatchObject({
    vm: { packages: [] },
    agents: {
      presets: {
        small: {
          implementer: { agent: "claude", model: "haiku" },
          reviewer: { agent: "codex", model: null },
        },
      },
      routing: [
        {
          name: "config-only",
          preset: "small",
          paths: ["**/*.yaml"],
          maxFiles: 3,
          maxLines: 40,
          review: "full",
        },
        {
          name: "infra",
          preset: "Small Model",
          paths: ["terraform/**/*.tfvars"],
          maxFiles: 1,
          maxLines: 2000,
          review: "security",
        },
      ],
    },
  });
  expect(routing(rule(", review: none")).agents?.routing?.[0]?.review).toBe("none");
});

test("an invalid agents.routing rule invalidates the file with its path", () => {
  const invalid = (file: ReturnType<typeof routing>) =>
    file.error?.replace("`.agents/paws.yaml` is invalid: ", "");
  expect(invalid(routing(rule(), rule()))).toBe(
    "/agents/routing/1/name repeats the route name config-only",
  );
  expect(invalid(routing(rule().replace('"**/*.yaml"', '"../x.yaml"')))).toBe(
    "/agents/routing/0/paths/0 must stay in the repository",
  );
  expect(invalid(routing(rule().replace("max_files: 3", "max_files: 0")))).toStartWith(
    "/agents/routing/0/max_files ",
  );
  expect(invalid(routing(rule().replace(", max_lines: 40", "")))).toStartWith(
    "/agents/routing/0/max_lines ",
  );
  expect(invalid(routing(rule(", review: skip")))).toStartWith("/agents/routing/0/review ");
  const many = Array.from({ length: 21 }, (_, index) =>
    rule().replace("config-only", `rule-${index}`),
  );
  expect(invalid(routing(...many))).toStartWith("/agents/routing ");
  expect(invalid(routing(rule(", model: opus")))).toBe(
    '/agents/routing/0 Unrecognized key: "model"',
  );
  expect(invalid(routing(rule().replace("preset: small", "preset: tiny")))).toBe(
    "/agents/routing/0/preset names tiny, which /agents/presets does not define",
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
