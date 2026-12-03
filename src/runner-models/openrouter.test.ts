import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { bindAgentAccount, createAgentAccount, putWorkspaceUser, syncWorkspaceMember } from "../db";
import { createRunnerWork } from "../runner-work";
import { workspaceId } from "../workspace";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { createRunnerModels } from ".";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const OPENROUTER = {
  data: [
    {
      id: "qwen/qwen3-coder",
      name: "Qwen: Qwen3 Coder",
      context_length: 262_144,
      supported_parameters: ["temperature", "tools"],
    },
    {
      id: "acme/no-tools",
      name: "Acme: No Tools",
      context_length: 32_000,
      supported_parameters: ["temperature"],
    },
    {
      id: "google/gemini-3-pro",
      name: "Google: Gemini 3 Pro",
      context_length: 1_048_576,
      supported_parameters: ["tools"],
    },
  ],
};

async function fixture(options: { apiKey: boolean; probed?: boolean }) {
  const { db, close } = await tempStore();
  open.push(close);
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "openrouter-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = workspaceId();
  const runnerId = workspaceId();
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({
        id: workspace,
        linearOrganizationId: workspace,
        name: "OpenRouter",
        createdAt: now,
      }),
  );
  await syncWorkspaceMember(db, {
    workspaceId: workspace,
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now,
  });
  if (options.probed)
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runner).values({
          id: runnerId,
          workspaceId: workspace,
          ownerUserId: userId,
          name: "OpenRouter host",
          status: "active",
          createdAt: now,
          lastSeenAt: now,
        }),
      (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent: "opencode" }),
      (q) =>
        q.orm.insert(q.t.agentModelCatalog).values({
          runnerId,
          userId,
          agent: "opencode",
          model: "",
          resultJson: {
            executionId: "01M5GCQ27RE0YMKT767K0P3451",
            commandId: "probe-1",
            role: "reviewer",
            stopReason: "end_turn",
            timedOut: false,
            cancelled: false,
            authRequired: false,
            agentExited: true,
            models: [{ id: "opencode-go/deepseek-v4-pro", name: "DeepSeek V4 Pro" }],
          },
          updatedAt: now,
        }),
    );
  if (options.probed) {
    const account = await createAgentAccount(db, {
      workspaceId: workspace,
      ownerUserId: userId,
      agent: "opencode",
      label: "openrouter",
      now,
    });
    await bindAgentAccount(db, {
      workspaceId: workspace,
      userId,
      accountId: account.id,
      runnerId,
      now,
    });
  }
  let answer: () => Response = () => Response.json(OPENROUTER);
  const urls: string[] = [];
  const models = createRunnerModels({
    store: db,
    work: createRunnerWork({
      store: db,
      keyId: "openrouter",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32, 7),
    }),
    fetch: (async (url: string) => {
      urls.push(url);
      return url.includes("openrouter.ai") ? answer() : Response.json({});
    }) as unknown as typeof fetch,
    *apiKeyAccountSteps(_q, principal, agent) {
      return options.apiKey && principal.userId === userId && agent === "opencode";
    },
  });
  const opencode = async () =>
    (await models.read({ workspaceId: workspace, userId })).find(
      (catalog) => catalog.agent === "opencode",
    );
  return {
    models,
    opencode,
    urls,
    answer: (next: () => Response) => (answer = next),
  };
}

test("an API-key OpenCode account lists OpenRouter's tool models by name with their context", async () => {
  const { models, opencode, urls } = await fixture({ apiKey: true });
  await models.refreshDefaults();
  expect(urls).toContain("https://openrouter.ai/api/v1/models");
  expect((await opencode())?.models).toEqual([
    {
      id: "openrouter/google/gemini-3-pro",
      name: "Google: Gemini 3 Pro · 1M context",
      longContext: true,
      efforts: null,
      defaultEffort: null,
    },
    {
      id: "openrouter/qwen/qwen3-coder",
      name: "Qwen: Qwen3 Coder · 262K context",
      longContext: false,
      efforts: null,
      defaultEffort: null,
    },
  ]);
});

test("OpenRouter models follow the runner's probed OpenCode models", async () => {
  const { models, opencode } = await fixture({ apiKey: true, probed: true });
  await models.refreshDefaults();
  expect((await opencode())?.models.map((model) => model.id)).toEqual([
    "opencode-go/deepseek-v4-pro",
    "openrouter/google/gemini-3-pro",
    "openrouter/qwen/qwen3-coder",
  ]);
});

test("a member without an API-key OpenCode account gets no OpenRouter models", async () => {
  const unprobed = await fixture({ apiKey: false });
  await unprobed.models.refreshDefaults();
  expect(await unprobed.opencode()).toBeUndefined();
  const probed = await fixture({ apiKey: false, probed: true });
  await probed.models.refreshDefaults();
  expect((await probed.opencode())?.models.map((model) => model.id)).toEqual([
    "opencode-go/deepseek-v4-pro",
  ]);
});

test("a failed OpenRouter fetch keeps the previous list", async () => {
  const { models, opencode, answer } = await fixture({ apiKey: true });
  await models.refreshDefaults();
  const listed = (await opencode())?.models;
  expect(listed).toHaveLength(2);
  answer(() => new Response("unavailable", { status: 503 }));
  await models.refreshDefaults();
  expect((await opencode())?.models).toEqual(listed!);
  answer(() => {
    throw new TypeError("fetch failed");
  });
  await models.refreshDefaults();
  expect((await opencode())?.models).toEqual(listed!);
});
