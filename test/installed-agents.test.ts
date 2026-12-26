import { expect, test } from "bun:test";
import type { InstalledAgentsResponse } from "../src/dashboard";
import { builtinAgentProviders, createFakeAgentProvider } from "../src/plugins";
import { handleInstalledAgentsRequest } from "../src/server/installed-agents";

type Installed = ReturnType<Parameters<typeof handleInstalledAgentsRequest>[2]>;

async function list(installed: Installed, role: "admin" | "member" = "member") {
  const request = new Request("http://127.0.0.1:8787/api/agents");
  const response = handleInstalledAgentsRequest(request, { role }, () => installed);
  expect(response.status).toBe(200);
  return (await response.json()) as InstalledAgentsResponse;
}

test("a Paws without an agent lists none and says who may add one", async () => {
  expect(await list([])).toEqual({ admin: false, agents: [] });
  expect(await list([], "admin")).toEqual({ admin: true, agents: [] });
});

test("an installed agent brings its name, sign-ins and models, and no code or secret", async () => {
  expect((await list([createFakeAgentProvider()])).agents).toEqual([
    {
      id: "sample-agent",
      label: "Sample agent",
      signIns: [
        { id: "plan", kind: "token", billing: "subscription", help: "Paste the sample token." },
        { id: "key", kind: "api-key", billing: "api_key", vendor: "Sample" },
      ],
      models: [{ id: "sample", label: "Sample", efforts: ["low", "high"] }],
      supports: {
        presets: false,
        sharedKeys: false,
        extraUsage: false,
        skills: false,
        hooks: false,
      },
    },
  ]);
});

test("an added agent offers only the sign-ins Paws can use for it", async () => {
  const sample = createFakeAgentProvider();
  const [token, key] = sample.signIns;
  const spare = { ...token!, id: "spare" };
  const { agents } = await list([{ ...sample, signIns: [spare, token!, key!] }]);
  expect(agents[0]?.signIns.map((method) => method.id)).toEqual(["plan", "key"]);
});

test("skills and hooks are supported only by agents with a place for them", async () => {
  const { agents } = await list(builtinAgentProviders());
  expect(agents.map(({ id, supports }) => [id, supports.skills, supports.hooks])).toEqual([
    ["claude", true, true],
    ["codex", true, true],
    ["opencode", false, false],
  ]);
  expect(agents.every((agent) => agent.supports.presets && agent.supports.sharedKeys)).toBe(true);
});

test("a removed agent leaves the list, and one whose models fail does not hide the others", async () => {
  const broken = {
    ...createFakeAgentProvider("broken-agent"),
    models: () => {
      throw new Error("No models");
    },
  };
  const builtins = builtinAgentProviders().filter((p) => p.definition.name !== "codex");
  const { agents } = await list([...builtins, broken]);
  expect(agents.map((agent) => agent.id)).toEqual(["claude", "opencode", "broken-agent"]);
  expect(agents.at(-1)).not.toHaveProperty("models");
});

test("the list only answers reads", () => {
  const request = new Request("http://127.0.0.1:8787/api/agents", { method: "POST" });
  expect(handleInstalledAgentsRequest(request, { role: "admin" }, () => []).status).toBe(405);
});
