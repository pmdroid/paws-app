import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRouteSupport } from "../../../src/plugins/api";

const PACKAGES = {
  "anthropic-messages": "anthropic",
  "openai-responses": "openai/responses",
  "openai-chat": "openai-compatible",
} as const;

// Why: OpenCode names a model after its provider entry, and `privateEnv` calls that one `paws`.
const modelName = (route: { model: string }) => `paws/${route.model}`;

export const openCodeRoute: AgentRouteSupport = {
  protocols: ["anthropic-messages", "openai-responses", "openai-chat"],
  refusedSettings: [],
  full: true,
  env: (_route, key) => ({ PAWS_INFERENCE_API_KEY: key }),
  atStart: "select-model",
  modelName,
  /* Security: OpenCode hands its whole environment to each command it runs, so the key goes in a
   * private file that only its configuration names. The repository's own OpenCode settings and
   * plugins stay unread, because either could send the key somewhere else. That also turns off the
   * search for the repository's instructions, so the configuration names that file itself.
   */
  async privateEnv(route, key, { folder, worktree }) {
    const file = join(folder, "key");
    await writeFile(file, key, { mode: 0o600, flag: "wx" });
    const config = join(folder, "config");
    await mkdir(config, { mode: 0o700 });
    const instructions = ["AGENTS.md", "CLAUDE.md"]
      .map((name) => join(worktree, name))
      .filter((path) => existsSync(path))
      .slice(0, 1);
    return {
      OPENCODE_CONFIG_DIR: config,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: modelName(route),
        instructions,
        providers: {
          paws: {
            package: `@opencode/ai/providers/${PACKAGES[route.protocol]}`,
            name: route.provider,
            settings: {
              // Why: Claude adds `/v1` to an Anthropic address by itself, and OpenCode doesn't.
              baseURL:
                route.protocol === "anthropic-messages" ? `${route.baseUrl}/v1` : route.baseUrl,
              apiKey: `{file:${file}}`,
            },
            models: { [route.model]: {} },
          },
        },
      }),
    };
  },
};
