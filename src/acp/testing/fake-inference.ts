import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";

type OpenCodeConfig = {
  model: string;
  providers: Record<string, { package: string; settings: { baseURL: string; apiKey: string } }>;
};

const PATHS: Record<string, string> = {
  "@opencode/ai/providers/anthropic": "/messages",
  "@opencode/ai/providers/openai/responses": "/responses",
  "@opencode/ai/providers/openai-compatible": "/chat/completions",
};

/* Why: Each branch reads the address, key and model from where that agent's real program reads them. */
function target(): { url: string; headers: Record<string, string>; model: string } {
  const env = process.env;
  if (env.ANTHROPIC_BASE_URL)
    return {
      url: env.ANTHROPIC_BASE_URL + "/v1/messages",
      headers: { authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN!}` },
      model: env.ANTHROPIC_MODEL!,
    };
  if (env.OPENCODE_CONFIG_CONTENT) {
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as OpenCodeConfig;
    const [name] = config.model.split("/", 1);
    const provider = config.providers[name!]!;
    const file = /^\{file:(.+)\}$/.exec(provider.settings.apiKey)![1]!;
    const key = readFileSync(file, "utf8").trim();
    return {
      url: provider.settings.baseURL + PATHS[provider.package]!,
      headers: provider.package.endsWith("/anthropic")
        ? { "x-api-key": key }
        : { authorization: `Bearer ${key}` },
      model: config.model.slice(name!.length + 1),
    };
  }
  const config = parse(readFileSync(join(env.CODEX_HOME!, "config.toml"), "utf8")) as unknown as {
    model: string;
    model_provider: string;
    model_providers: Record<string, { base_url: string; env_key: string }>;
  };
  const provider = config.model_providers[config.model_provider]!;
  return {
    url: provider.base_url + "/responses",
    headers: { authorization: `Bearer ${env[provider.env_key]!}` },
    model: config.model,
  };
}

export async function askProvider() {
  const { url, headers, model } = target();
  const response = await fetch(url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ model }),
    tls: { rejectUnauthorized: false },
  });
  return response.status;
}
