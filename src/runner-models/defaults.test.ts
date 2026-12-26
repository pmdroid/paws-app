import { expect, test } from "bun:test";
import { BUNDLED_AGENT_EFFORTS } from "../config";
import { builtinAgentProviders } from "../plugins";
import { defaultModels, modelsDevAdditions } from "./defaults";

const agents = builtinAgentProviders();
const agent = (id: string) => agents.find(({ definition }) => definition.name === id)!;

test("the default Codex models start with the newest and merge without duplicates", () => {
  const newest = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"];
  expect(defaultModels(agent("codex"))!.models.slice(0, 3)).toEqual(newest);
  const models = Object.fromEntries([...newest, "gpt-7-nova", "o9"].map((id) => [id, { id }]));
  const added = modelsDevAdditions({ openai: { models } }, agents);
  const codex = defaultModels(agent("codex"), added.get("codex"))!.models;
  expect(codex.slice(0, 3)).toEqual(newest);
  expect(codex.at(-1)).toBe("gpt-7-nova");
  expect(new Set(codex).size).toBe(codex.length);
  expect(added.get("claude")).toEqual([]);
});

test("each plugin names its default model, and its efforts match the environment settings", () => {
  for (const [id, model] of [
    ["claude", "fable"],
    ["codex", "gpt-6.1-sol"],
  ] as const)
    expect(defaultModels(agent(id))).toMatchObject({
      defaultModel: model,
      efforts: BUNDLED_AGENT_EFFORTS[id],
    });
});

test("a plugin without models, or whose models fail, has no default list", () => {
  expect(defaultModels(agent("opencode"))).toBeNull();
  const broken = () => {
    throw new Error("no models");
  };
  expect(defaultModels({ ...agent("codex"), models: broken })).toBeNull();
});
