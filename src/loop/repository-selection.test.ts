import { expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { manageHelpers } from "../helper-models";
import { recordLinearInstallation } from "../db";
import { interpretRepositoryAnswer } from "./repository-selection";
import { classifyTask, createIntakeHelper, type TaskClassification } from "./task-classifier";
import { tempStore } from "../../test/pglite";
import { tempHome } from "../../test/helpers";

test("workspace intake uses checked answers without a runner, VM or agent account", async () => {
  const { db: store, close } = await tempStore();
  try {
    const secretsDir = tempHome();
    const workspaceId = "workspace",
      sessionId = "session";
    await store.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: workspaceId, name: "Test", createdAt: 1, linearOrganizationId: "org" }),
      ),
    );
    await recordLinearInstallation(store, {
      sessionId,
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      teamId: "team",
      observedAtMs: 1,
    });
    const estimate = { paths: ["src/a.ts"], files: 1, lines: 12, confident: true };
    const answers: TaskClassification[] = [
      { mode: "code", estimate },
      { mode: "answer" },
      { mode: "artifact" },
      { mode: "plan", repository: true },
      { mode: "clarify", question: "Which file?" },
    ];
    const scripted: unknown[] = [
      ...answers,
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
    const helper = createIntakeHelper(store, secretsDir, model);
    const input = { sessionId, helper, signal: new AbortController().signal };
    const request = "Use this https://uploads.linear.app/secret";
    const repository = { owner: "acme", repo: "app", remoteUrl: "local" };
    const select = () =>
      interpretRepositoryAnswer({
        ...input,
        candidates: [repository],
        offered: [repository],
        answer: request,
      });
    expect(await classifyTask({ ...input, request })).toEqual({ mode: "code" });
    expect(
      await classifyTask({ ...input, request, fallback: { mode: "answer", repository: true } }),
    ).toEqual({ mode: "answer", repository: true });
    expect(await select()).toBeNull();
    expect(prompts).toHaveLength(0);
    const response = await manageHelpers(
      new Request("http://localhost/api/settings/helpers", {
        method: "PUT",
        body: JSON.stringify({ revision: 0, key: "mock-key" }),
      }),
      { workspaceId, userId: "admin", role: "admin", teamIds: [], authenticatedAt: 1 },
      { store, secretsDir, check: async () => true },
    );
    expect(response.ok).toBe(true);
    for (const answer of answers) expect(await classifyTask({ ...input, request })).toEqual(answer);
    expect(await select()).toBeNull();
    expect(await select()).toEqual(repository);
    expect(prompts).toHaveLength(7);
    for (const prompt of prompts) expect(prompt).not.toContain("uploads.linear.app");
  } finally {
    await close();
  }
});
