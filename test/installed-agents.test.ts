import { expect, test } from "bun:test";
import { agentLabels, agentsWith } from "../src/db";
import {
  createFakeAgentProvider,
  type AgentBrowserSignIn,
  type AgentProvider,
} from "../src/plugins";
import { skillAgents } from "../src/skills";
import { factsOf } from "./agent-facts";
import { listAgents } from "./installed-agents-fixture";
import { createClaudeProvider, createCodexProvider } from "./plugin-sources";

const twoAgents = () => [createClaudeProvider(), createCodexProvider()];

test("an agent that isn't installed is offered nowhere and has no name", async () => {
  const providers = twoAgents();
  const store = { agentProviders: () => factsOf(...providers) };
  expect((await listAgents(providers)).map(({ id }) => id)).toEqual(["claude", "codex"]);
  expect(agentsWith(store, "skills")).toEqual(["claude", "codex"]);
  expect(agentsWith(store, "hooks")).toEqual(["claude", "codex"]);
  expect(agentLabels(store, ["claude", "opencode"])).toBe("Claude, opencode");
  expect(() => skillAgents(store, ["opencode"])).toThrow("Skills do not apply to opencode.");
});

test("an added agent gets the skills, hooks and reviews that its plugin declares", async () => {
  const able: AgentProvider = {
    ...createFakeAgentProvider("able-agent"),
    label: "Able",
    skills: true,
    hooks: true,
    review: "session",
  };
  const providers = [...twoAgents(), able, createFakeAgentProvider("plain-agent")];
  const store = { agentProviders: () => factsOf(...providers) };
  const supports = Object.fromEntries(
    (await listAgents(providers)).map((agent) => [agent.id, agent.supports]),
  );
  expect(supports["able-agent"]).toMatchObject({ skills: true, hooks: true, review: true });
  expect(supports["plain-agent"]).toMatchObject({ skills: false, hooks: false, review: false });
  for (const ability of ["skills", "hooks"] as const)
    expect(agentsWith(store, ability)).toEqual(["claude", "codex", "able-agent"]);
  expect(skillAgents(store, ["able-agent"])).toEqual(["able-agent"]);
  expect(() => skillAgents(store, ["plain-agent"])).toThrow("Skills do not apply to");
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
  const provider = {
    ...createFakeAgentProvider(),
    defaultSignIn: { subscription: browser.id },
    signIns: [browser],
  };
  expect((await listAgents([provider]))[0]!.signIns).toEqual([]);
});
