import { expect, test } from "bun:test";
import { parquetExporter } from "../packages/plugin-cost-export/src/plugin";
import {
  createPluginRegistry,
  definePlugin,
  PLUGIN_API_VERSION,
  settingsPart,
  type PluginDefinition,
} from "../src/plugins";

const host = {
  apiVersion: PLUGIN_API_VERSION,
  vm: { readKey: async () => null, vmId: async () => null },
  network: { readSecret: async () => null, settings: async () => ({}) },
};
async function definitionOf(id: string): Promise<PluginDefinition> {
  if (id === "exporter:parquet") return parquetExporter.definition;
  const name = id.split(":")[1]!;
  const module = await import(`../packages/plugin-${name}/src/index.ts`);
  return (await module.default(host)).definition;
}

function accepts(id: string, { settings, hosts, configSchema }: PluginDefinition) {
  const [kind, name] = id.replace(/ .*/, "").split(":") as [PluginDefinition["kind"], string];
  const definition = definePlugin({
    kind,
    name,
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: "1.0.0",
    needs: [],
    ...(hosts ? { hosts } : {}),
    ...(settings ? { settings } : { configSchema }),
    ...(hosts ? { hosts } : {}),
    ...(kind === "vm-provider" ? { vm: { label: name } } : {}),
  } as PluginDefinition);
  const registry = createPluginRegistry([{ definition }]);
  // Why: Paws fills in the defaults of settings before it checks them, and passes the options of a check as they are.
  const defaults = settings && settingsPart(settings, "workspace").defaults;
  return (values: object) => registry.validateConfig(`${kind}:${name}`, { ...defaults, ...values });
}

const vault = { name: "ci tests", repositories: ["acme/web"] };
const vaults = (...list: unknown[]) => ({ vaults: list });
const server = { id: "docs", url: "https://mcp.example.com/a", tools: ["read"], roles: [] };
const servers = (...list: unknown[]) => ({ servers: list });
const event = { start_as: "user-1" };
const sentry = { ...event, organization: "acme", projects: { web: { repository: "acme/web" } } };
const project = (more: object) => ({
  ...sentry,
  projects: { "web app": { repository: "acme/web", ...more } },
});
const jira = { site: "acme", email: "paws@example.test", startLabel: "paws" };
const hetzner = { location: "fsn1", serverType: "cpx31" };
const tools = Array.from({ length: 7 }, (_, at) => `tool-${at}`);
const paths = (count: number) => Array.from({ length: count }, (_, at) => `/page-${at}`);
const strings = (count: number) => Array.from({ length: count }, (_, at) => `check ${at}`);

const INPUTS: Record<string, { accepted: object[]; refused: object[] }> = {
  "secrets-provider:1password": {
    accepted: [
      {},
      vaults(),
      vaults(vault, vault),
      vaults({ ...vault, repositories: [] }),
      vaults(...Array.from({ length: 20 }, () => vault)),
    ],
    refused: [
      { vaults: vault },
      { vaults: null },
      { other: 1 },
      vaults({ name: "ci" }),
      vaults({ ...vault, name: " ci" }),
      vaults({ ...vault, name: "a".repeat(101) }),
      vaults({ ...vault, note: "x" }),
      vaults({ ...vault, repositories: [""] }),
      vaults({ ...vault, repositories: strings(51) }),
      vaults(...Array.from({ length: 21 }, () => vault)),
    ],
  },
  "vm-provider:boat": {
    accepted: [
      {},
      { snapshot: "" },
      { snapshot: "bsh_abc" },
      { snapshot: "a.b-c_d", prepareSnapshot: false },
      { snapshot: `bsh_${"a".repeat(64)}` },
    ],
    refused: [
      { snapshot: "-a" },
      { snapshot: "a b" },
      { snapshot: "a".repeat(65) },
      { snapshot: 1 },
      { prepareSnapshot: "true" },
      { other: true },
    ],
  },
  "extension:ci-main": {
    accepted: [
      event,
      { ...event, start: "start", checks: [], max_per_day: 1 },
      { ...event, checks: ["test", "test"], max_per_day: 20 },
      { ...event, checks: strings(50), max_per_day: 2.0 },
    ],
    refused: [
      {},
      { start_as: "" },
      { ...event, start: "later" },
      { ...event, checks: "test" },
      { ...event, checks: [1] },
      { ...event, checks: strings(51) },
      { ...event, max_per_day: 0 },
      { ...event, max_per_day: 21 },
      { ...event, max_per_day: 1.5 },
      { ...event, max_per_day: "3" },
      { ...event, other: 1 },
    ],
  },
  "exporter:parquet": {
    accepted: [{}, { enabled: true }, { enabled: false, days: 1 }, { days: 92 }],
    refused: [{ enabled: "yes" }, { days: 0 }, { days: 93 }, { days: 1.5 }, { bucket: "a" }],
  },
  "vm-provider:exe-dev": {
    accepted: [{}, { exeDevImage: true }, { exeDevImage: false, exeDevStandalone: true }],
    refused: [{ exeDevImage: "yes" }, { exeDevStandalone: null }, { image: true }],
  },
  "issue-provider:github-issues": {
    accepted: [
      {},
      { startLabel: "go" },
      { reviewLabel: "in review", startedLabel: "a".repeat(50) },
    ],
    refused: [
      { startLabel: "" },
      { startLabel: " go" },
      { startLabel: "go " },
      { startLabel: "a\nb" },
      { startLabel: "a".repeat(51) },
      { startLabel: 1 },
      { label: "go" },
      { takeIssues: true },
    ],
  },
  "issue-provider:jira": {
    accepted: [
      jira,
      { ...jira, site: "https://acme.atlassian.net/", projects: "PAS, OPS", statusDone: "Done" },
      { ...jira, projects: "", statusStarted: "", signInClientId: "" },
    ],
    refused: [
      {},
      { ...jira, site: "https://jira.example.test" },
      { ...jira, email: "paws" },
      { ...jira, startLabel: "two words" },
      { ...jira, startLabel: "" },
      { ...jira, projects: "PAS;OPS" },
      { ...jira, apiToken: "x" },
    ],
  },
  "issue-provider:linear": {
    accepted: [
      {},
      { clientId: "" },
      { clientId: "client", webhooks: true, team: "ENG" },
      { updates: "quiet", mirrorQuestions: false },
      { updates: "detailed", sessionDone: "settled", sessionQuietMinutes: 120 },
    ],
    refused: [
      { updates: "loud" },
      { mirrorQuestions: "no" },
      { sessionDone: "merged" },
      { sessionQuietMinutes: 0 },
      { sessionQuietMinutes: 121 },
      { sessionQuietMinutes: 1.5 },
      { clientId: "two words" },
      { webhooks: "yes" },
      { team: 1 },
      { clientSecret: "x" },
      { webhookSecret: "x" },
    ],
  },
  "vm-provider:hetzner": {
    accepted: [
      hetzner,
      { ...hetzner, firewallId: "" },
      { ...hetzner, firewallId: "1234567890123456", placement: true },
    ],
    refused: [
      {},
      { location: "fsn1" },
      { ...hetzner, location: "FSN1" },
      { ...hetzner, serverType: "" },
      { ...hetzner, serverType: "a".repeat(64) },
      { ...hetzner, firewallId: "0" },
      { ...hetzner, firewallId: 12 },
      { ...hetzner, placement: "on" },
      { ...hetzner, token: "x" },
    ],
  },
  "extension:mcp": {
    accepted: [
      {},
      servers(),
      servers(server),
      servers({
        ...server,
        header: "X-Api-Key",
        format: "plain",
        tools: tools.slice(0, 6),
        read_only_confirmed: ["read"],
        roles: ["implementer", "reviewer"],
        data_may_leave_item: true,
        enabled: false,
        default_for_repositories: true,
        test_repository: "",
      }),
      servers(...Array.from({ length: 12 }, () => server)),
    ],
    refused: [
      servers({ ...server, roles: undefined }),
      servers({ ...server, tools: undefined }),
      servers({ ...server, id: "a" }),
      servers({ ...server, id: "docs1" }),
      servers({ ...server, url: "http://mcp.example.com" }),
      servers({ ...server, url: "https://user@mcp.example.com" }),
      servers({ ...server, url: "https://mcp.example.com/?a" }),
      servers({ ...server, url: `https://${"a".repeat(1020)}` }),
      servers({ ...server, header: "Cookie" }),
      servers({ ...server, format: "basic" }),
      servers({ ...server, tools }),
      servers({ ...server, tools: ["read", "read"] }),
      servers({ ...server, tools: ["Read"] }),
      servers({ ...server, read_only_confirmed: ["read", "read"] }),
      servers({ ...server, roles: ["owner"] }),
      servers({ ...server, roles: ["reviewer", "reviewer"] }),
      servers({ ...server, enabled: 1 }),
      servers({ ...server, test_repository: "a".repeat(201) }),
      servers({ ...server, key: "x" }),
      servers(...Array.from({ length: 13 }, () => server)),
    ],
  },
  "inference-provider:google-ai-plan": {
    accepted: [{}, { googleAiPlan: false }],
    refused: [{ googleAiPlan: "no" }, { googleAiPlan: null }, { model: "x" }],
  },
  "extension:sentry": {
    accepted: [
      sentry,
      { ...sentry, projects: {}, start: "start", max_per_day: 50 },
      project({ min_level: "fatal", min_events: 1 }),
      project({ min_events: 2 ** 53 }),
    ],
    refused: [
      event,
      { ...sentry, organization: undefined },
      { ...sentry, organization: "Acme" },
      { ...sentry, projects: [] },
      { ...sentry, projects: { web: {} } },
      project({ repository: "" }),
      project({ min_level: "info" }),
      project({ min_events: 0 }),
      project({ min_events: 1.5 }),
      project({ other: 1 }),
      { ...sentry, start: "" },
      { ...sentry, max_per_day: 51 },
      { ...sentry, start_as: "" },
      { ...sentry, other: 1 },
    ],
  },
  "network:tailscale": {
    accepted: [
      {},
      { tag: "tag:ci-1" },
      { keyExpirySeconds: 120, ephemeral: true },
      { keyExpirySeconds: 3600 },
    ],
    refused: [
      { tag: "ci" },
      { tag: "tag:" },
      { keyExpirySeconds: 119 },
      { keyExpirySeconds: 3601 },
      { keyExpirySeconds: 600.5 },
      { ephemeral: "no" },
      { credential: "x" },
    ],
  },
  "extension:accessibility": {
    accepted: [
      { pages: ["/"] },
      { pages: paths(20), colorSchemes: "dark" },
      { pages: ["not a path"] },
    ],
    refused: [
      {},
      { pages: [] },
      { pages: paths(21) },
      { pages: ["/", "/"] },
      { pages: ["/".padEnd(513, "a")] },
      { pages: ["/"], colorSchemes: "blue" },
      { pages: ["/"], other: 1 },
    ],
  },
  "extension:high-risk": {
    accepted: [
      {},
      { approve_when_reviews_are_clean: true },
      { approve_when_reviews_are_clean: false },
    ],
    refused: [
      { approve_when_reviews_are_clean: "true" },
      { approve_when_reviews_are_clean: null },
      { other: 1 },
    ],
  },
  "extension:page-speed": {
    accepted: [
      { paths: ["/"] },
      { paths: paths(16), scriptGrowthPercent: 0.5, scriptGrowthBytes: 0 },
      { paths: ["/a/b"], scriptGrowthBytes: 2 ** 53 },
    ],
    refused: [
      {},
      { paths: [] },
      { paths: paths(17) },
      { paths: ["/", "/"] },
      { paths: ["//a"] },
      { paths: ["/a?b"] },
      { paths: ["/a\\b"] },
      { paths: ["a"] },
      { paths: ["/"], scriptGrowthPercent: -1 },
      { paths: ["/"], scriptGrowthBytes: 1.5 },
      { paths: ["/"], other: 1 },
    ],
  },
  "extension:screenshots": {
    accepted: [
      { paths: ["/", "/a?b"] },
      { paths: paths(20), ignoreSelectors: [".ad", ".ad"], approval: "human" },
      { paths: ["/"], ignoreSelectors: [], approval: "report" },
    ],
    refused: [
      {},
      { paths: [] },
      { paths: paths(21) },
      { paths: ["/", "/"] },
      { paths: ["//a"] },
      { paths: ["/"], ignoreSelectors: [""] },
      { paths: ["/"], ignoreSelectors: ["a".repeat(201)] },
      { paths: ["/"], ignoreSelectors: strings(21) },
      { paths: ["/"], approval: "auto" },
      { paths: ["/"], other: 1 },
    ],
  },
  "extension:security-scan": {
    accepted: [
      {},
      { osv: true, minimumSeverity: "low", acceptedFindings: [] },
      { acceptedFindings: ["a".repeat(64), "a".repeat(64)] },
    ],
    refused: [
      { osv: "yes" },
      { minimumSeverity: "none" },
      { acceptedFindings: ["a".repeat(63)] },
      { acceptedFindings: "a".repeat(64) },
      { other: 1 },
    ],
  },
};

for (const [id, { accepted, refused }] of Object.entries(INPUTS)) {
  test(`${id} takes the values its settings allow and refuses others`, async () => {
    const takes = accepts(id, await definitionOf(id));
    for (const values of accepted) expect(takes(values), JSON.stringify(values)).toBe(true);
    for (const values of refused) expect(takes(values), JSON.stringify(values)).toBe(false);
  });
}
