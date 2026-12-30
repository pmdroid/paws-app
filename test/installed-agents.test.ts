import { expect, test } from "bun:test";
import { agentLabels, agentsWith } from "../src/db";
import type { AgentBrowserSignIn } from "../src/plugins";
import { factsOf } from "./agent-facts";
import { listAgents } from "./installed-agents-fixture";
import { createClaudeProvider, createCodexProvider, fakeAgent, agentWith } from "./plugin-sources";

const twoAgents = () => [createClaudeProvider(), createCodexProvider()];

test("an agent that isn't installed is offered nowhere and has no name", async () => {
  const providers = twoAgents();
  const store = { agentProviders: () => factsOf(...providers) };
  expect((await listAgents(providers)).map(({ id }) => id)).toEqual(["claude", "codex"]);
  expect(agentsWith(store, "hooks")).toEqual(["claude", "codex"]);
  expect(agentLabels(store, ["claude", "opencode"])).toBe("Claude, opencode");
});

test("an added agent gets the hooks and reviews that its plugin declares", async () => {
  const able = {
    ...fakeAgent("able-agent"),
    label: "Able",
    hooks: true,
    review: "session" as const,
  };
  const providers = [...twoAgents(), able, fakeAgent("plain-agent")];
  const store = { agentProviders: () => factsOf(...providers) };
  const supports = Object.fromEntries(
    (await listAgents(providers)).map((agent) => [agent.id, agent.supports]),
  );
  expect(supports["able-agent"]).toMatchObject({ hooks: true, review: true });
  expect(supports["plain-agent"]).toMatchObject({ hooks: false, review: false });
  expect(agentsWith(store, "hooks")).toEqual(["claude", "codex", "able-agent"]);
});

test("a package from elsewhere cannot offer a browser sign-in", async () => {
  const browser: AgentBrowserSignIn = {
    kind: "browser",
    id: "browser",
    label: "Browser",
    description: "Signs in on a page.",
    link: { label: "About it", url: "https://sample.example/browser" },
    start: async () => ({ url: "https://sample.example", flow: null }),
    finish: async () => ({ state: "refused", message: "No", canRetry: false }),
    refresh: async () => ({ state: "refused" }),
    runnerFiles: () => [],
  };
  const provider = agentWith("sample-agent", browser);
  expect((await listAgents([provider]))[0]!.signIns).toEqual([]);
});
