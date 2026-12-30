import { MockLanguageModelV4 } from "ai/test";
import { manageHelpers } from "../src/helper-models";
import type { Db } from "../src/db";
import { tempHome } from "./helpers";
import { savedProviderKey } from "./saved-provider-key";

import { helperText } from "../src/plugins/api";
export const mockGeneration = (model: MockLanguageModelV4) =>
  helperText(() => model, { auth: "bearer", noCredit: /credit/ });

export function mockHelperModel(store: Db, workspaceId: string) {
  const answers: string[] = [];
  const prompts: string[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      prompts.push(
        prompt
          .flatMap((p) =>
            typeof p.content === "string"
              ? [p.content]
              : p.content.map((c) => (c.type === "text" ? c.text : "")),
          )
          .join(""),
      );
      return {
        content: [{ type: "text" as const, text: answers.shift() ?? "" }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: { total: 6, noCache: 6, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 4, text: 4, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
  const host = { store, model: mockGeneration(model), secretsDir: tempHome() };
  async function enable() {
    await savedProviderKey(store, host.secretsDir, {
      workspaceId,
      provider: "north",
      key: "test-key",
    });
    const res = await manageHelpers(
      new Request("http://localhost/api/settings/helpers", {
        method: "PUT",
        body: JSON.stringify({ revision: 0, provider: "north", model: "north-small" }),
      }),
      { workspaceId, userId: "admin", role: "admin", teamIds: [], authenticatedAt: 1 },
      host,
    );
    if (!res.ok) throw new Error("Unable to configure mock helper");
  }
  return { host, enable, answers, prompts };
}
