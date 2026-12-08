import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach } from "bun:test";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function tempHome() {
  const home = mkdtempSync(join(tmpdir(), "paws-presets-"));
  homes.push(home);
  return home;
}
import { loadDeploymentDefaults, useMemorySettings } from "../config";
import { handleAgentSettingsRequest } from "./handler";

test("only admins can save the allowlist and it must permit each default", async () => {
  const options = { home: tempHome(), csrfToken: "test", role: "admin" };
  const memory = useMemorySettings(
    options.home,
    undefined,
    loadDeploymentDefaults({
      PAWS_DEFAULT_IMPLEMENTER_AGENT: "codex",
      PAWS_DEFAULT_IMPLEMENTER_MODEL: "gpt-6.1-sol",
      PAWS_DEFAULT_REVIEWER_AGENT: "codex",
      PAWS_DEFAULT_REVIEWER_MODEL: "gpt-6.2-sol",
      PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT: "claude",
      PAWS_DEFAULT_REVIEWER_FALLBACK_MODEL: "claude-opus-4-7",
    }),
  );
  try {
    const defaults = {
      implementer: { agent: "codex", model: "gpt-6.1-sol" },
      reviewer: { agent: "codex", model: "gpt-6.2-sol" },
    };
    const allowed = { agents: ["codex", "claude"], models: { codex: ["sol"], claude: ["opus"] } };
    const url = "http://localhost/api/settings/agents";
    const put = async (body: unknown, role = options.role) =>
      (await handleAgentSettingsRequest(
        new Request(url, {
          method: "PUT",
          headers: { "content-type": "application/json", "x-paws-csrf": "test" },
          body: JSON.stringify(body),
        }),
        { ...options, role },
      ))!;
    const get = async () => (await handleAgentSettingsRequest(new Request(url), options))!.json();
    expect((await put({ defaults, allowed }, "member")).status).toBe(403);
    const saved = await put({ defaults, allowed });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ allowed });
    const refused = await put({ defaults, allowed: { models: { codex: ["gpt-6.2-sol"] } } });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: "The implementer default is not allowed for this workspace",
    });
    const excludedAgent = await put({ defaults, allowed: { agents: ["codex"] } });
    expect(excludedAgent.status).toBe(400);
    expect(await excludedAgent.json()).toMatchObject({
      error: "The reviewerFallback default is not allowed for this workspace",
    });
    expect(await get()).toMatchObject({ defaults, allowed });
    expect((await put({ defaults })).status).toBe(200);
    expect(await get()).not.toHaveProperty("allowed");
  } finally {
    memory.release();
  }
});

test("agents settings save and return presets and refuse duplicate names", async () => {
  const options = { home: tempHome(), csrfToken: "test" };
  useMemorySettings(options.home);
  const settings = {
    defaults: {
      implementer: { agent: "claude", model: "opus" },
      reviewer: { agent: "codex", model: "review" },
    },
    presets: {
      Opus: {
        implementer: { agent: "claude", model: "opus" },
        reviewer: { agent: "codex", model: "review" },
      },
      Codex: {
        implementer: { agent: "codex", model: "codex" },
        reviewer: { agent: "claude", model: "opus" },
      },
    },
  };
  const request = (body?: unknown) =>
    new Request("http://localhost/api/settings/agents", {
      method: body ? "PUT" : "GET",
      headers: { "content-type": "application/json", "x-paws-csrf": "test" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  expect((await handleAgentSettingsRequest(request(settings), options))?.status).toBe(200);
  expect(await (await handleAgentSettingsRequest(request(), options))!.json()).toMatchObject({
    presets: settings.presets,
  });
  expect(
    (
      await handleAgentSettingsRequest(
        request({ ...settings, presets: { ...settings.presets, opus: settings.presets.Opus } }),
        options,
      )
    )?.status,
  ).toBe(400);
});
