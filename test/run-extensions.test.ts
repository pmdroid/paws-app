import { test, expect } from "bun:test";
import { createFakeGitReader } from "../src/closeout-spec";
import {
  parseRepositoryConfig,
  readMirrorRepositoryConfig,
  livePreviewFor,
  secretsForRun,
} from "../src/repository-config";
const yaml = `version: 1
preview:
  command: bun run dev
  port: 3000
  time_limit_minutes: 10
  secrets: [TEST_DB]
  fixtures: { NODE_ENV: development }
secrets:
  provider: secrets-provider:1password
  values:
    TEST_DB: {ref: op://ci/db/url, for: [checks, preview]}
    OTHER: op://ci/db/key
    AGENT_EXAMPLE: {ref: op://ci/db/example, for: [agent]}
tools: [agent-tool:mcp/sentry, agent-tool:unknown]
`;
test("trusted main supplies previews, browser checks and per-target names", async () => {
  const reader = createFakeGitReader({ ".agents/paws.yaml": yaml });
  const config = await readMirrorRepositoryConfig("mirror", reader);
  expect(config.error).toBeUndefined();
  expect(config.mainCommit).toBe(reader.commit);
  expect(config.browser_check).toEqual({ command: "bun run dev", port: 3000 });
  expect(livePreviewFor(config)).toMatchObject({ expose: "node_port", timeLimitMinutes: 10 });
  expect(secretsForRun(config, "implementer")).toEqual([
    { name: "TEST_DB", ref: "op://ci/db/url", targets: ["preview"] },
    { name: "AGENT_EXAMPLE", ref: "op://ci/db/example", targets: ["agent"] },
  ]);
  expect(secretsForRun(config, "checks").map((r) => r.name)).toEqual(["TEST_DB", "OTHER"]);
  expect(config.tools).toHaveLength(2);
  const candidate = parseRepositoryConfig(yaml, "probes");
  expect(candidate.tools).toBeUndefined();
  expect(candidate.secrets).toBeUndefined();
  expect(livePreviewFor(candidate)).toBeUndefined();
  expect(parseRepositoryConfig(yaml.replace("NODE_ENV", "APP_TOKEN")).error).toBeDefined();
  expect(parseRepositoryConfig(yaml.replace("TEST_DB:", "test:")).error).toBeDefined();
  const legacy = parseRepositoryConfig("version: 1\nbrowser_check: { command: dev, port: 4321 }");
  expect(legacy.browser_check?.port).toBe(4321);
  expect(livePreviewFor(legacy)).toBeUndefined();
});
