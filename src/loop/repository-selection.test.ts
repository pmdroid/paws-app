import { expect, test } from "bun:test";
import { mockGeneration } from "../../test/mock-helper-model";
import { MockLanguageModelV4 } from "ai/test";
import { manageHelpers } from "../helper-models";
import { interpretRepositoryAnswer } from "./repository-selection";
import { createIntakeHelper } from "./intake-helper";
import { tempStore } from "../../test/pglite";
import { tempHome } from "../../test/helpers";
import { savedProviderKey } from "../../test/saved-provider-key";

test("a repository answer is read with a checked helper answer, without a runner, VM or agent account", async () => {
  const { db: store, close } = await tempStore();
  try {
    const secretsDir = tempHome();
    const workspaceId = "workspace";
    await store.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: workspaceId, name: "Test", createdAt: 1, linearOrganizationId: null }),
      ),
    );
    const scripted: unknown[] = [
      { repositoryFullName: "missing/repo" },
      { repositoryFullName: "acme/app" },
    ];
    const prompts: string[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return {
          content: [{ type: "text" as const, text: JSON.stringify(scripted.shift()) }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });
    const helper = createIntakeHelper(store, secretsDir, mockGeneration(model));
    const input = { workspaceId, helper, signal: new AbortController().signal };
    const request = "Use this https://uploads.linear.app/secret";
    const repository = { owner: "acme", repo: "app", remoteUrl: "local" };
    const select = () =>
      interpretRepositoryAnswer({
        ...input,
        candidates: [repository],
        offered: [repository],
        answer: request,
      });
    expect(await select()).toBeNull();
    expect(prompts).toHaveLength(0);
    await savedProviderKey(store, secretsDir, { workspaceId, provider: "north", key: "mock-key" });
    const response = await manageHelpers(
      new Request("http://localhost/api/settings/helpers", {
        method: "PUT",
        body: JSON.stringify({ revision: 0, provider: "north", model: "north-small" }),
      }),
      { workspaceId, userId: "admin", role: "admin", teamIds: [], authenticatedAt: 1 },
      { store, secretsDir },
    );
    expect(response.ok).toBe(true);
    expect(await select()).toBeNull();
    expect(await select()).toEqual(repository);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) expect(prompt).not.toContain("uploads.linear.app");
  } finally {
    await close();
  }
});
