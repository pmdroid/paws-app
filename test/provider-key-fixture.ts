import { createProvider as anthropic } from "../packages/plugin-anthropic/src/plugin";
import { createProvider as openai } from "../packages/plugin-openai/src/plugin";
import { createProvider as openrouter } from "../packages/plugin-openrouter/src/plugin";

const providers = { anthropic: anthropic(), openai: openai(), openrouter: openrouter() };

export const providerKey = (name: keyof typeof providers, state: string, agents: string[]) => ({
  name,
  label: providers[name].label,
  key: providers[name].key,
  saved: state !== "missing",
  state,
  agents,
});
