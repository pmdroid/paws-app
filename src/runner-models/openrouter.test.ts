import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { bindAgentAccount, createAgentAccount, putWorkspaceUser, syncWorkspaceMember } from "../db";
import { createRunnerWork } from "../runner-work";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { createRunnerModels } from ".";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const model = (id: string, name: string, context: number, parameters: string[]) => ({
  id,
  name,
  context_length: context,
  supported_parameters: parameters,
});
const OPENROUTER = {
  data: [
    model("qwen/qwen3-coder", "Qwen: Qwen3 Coder", 262_144, ["temperature", "tools"]),
    model("acme/no-tools", "Acme: No Tools", 32_000, ["temperature"]),
    model("google/gemini-3-pro", "Google: Gemini 3 Pro", 1_048_576, ["tools"]),
  ],
};
const PROBE = {
  executionId: "01M5GCQ27RE0YMKT767K0P3451",
  commandId: "probe-1",
  role: "reviewer",
  stopReason: "end_turn",
  timedOut: false,
  cancelled: false,
  authRequired: false,
  agentExited: true,
  models: [{ id: "opencode-go/deepseek-v4-pro", name: "DeepSeek V4 Pro" }],
};

async function fixture(options: { apiKey: boolean; probed?: boolean }) {
  const { db, close } = await tempStore();
  open.push(close);
  const now = Date.now();
  const [workspaceId, runnerId] = [randomUUID(), randomUUID()];
  const userId = await putWorkspaceUser(db, {
    id: randomUUID(),
    linearUserId: "openrouter-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: workspaceId, linearOrganizationId: workspaceId, name: "OR", createdAt: now }),
  );
  await syncWorkspaceMember(db, {
    ...{ workspaceId, userId, role: "admin", active: true, teamIds: [], now },
  });
  if (options.probed) {
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runner).values({
          ...{ id: runnerId, workspaceId, ownerUserId: userId, name: "OR host", status: "active" },
          ...{ createdAt: now, lastSeenAt: now },
        }),
      (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent: "opencode" }),
      (q) =>
        q.orm.insert(q.t.agentModelCatalog).values({
          ...{ runnerId, userId, agent: "opencode", model: "", resultJson: PROBE, updatedAt: now },
        }),
    );
    const account = await createAgentAccount(db, {
      ...{ workspaceId, ownerUserId: userId, agent: "opencode", label: "or", now },
    });
    await bindAgentAccount(db, { workspaceId, userId, accountId: account.id, runnerId, now });
  }
  let answer: () => Response = () => Response.json(OPENROUTER);
  const models = createRunnerModels({
    store: db,
    work: createRunnerWork({
      store: db,
      keyId: "openrouter",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32, 7),
    }),
    fetch: (async (url: string) =>
      url === "https://openrouter.ai/api/v1/models"
        ? answer()
        : Response.json({})) as unknown as typeof fetch,
    *apiKeyAccountSteps(_q, principal, agent) {
      yield* [];
      return options.apiKey && principal.userId === userId && agent === "opencode";
    },
  });
  const opencode = async () =>
    (await models.read({ workspaceId, userId })).find((catalog) => catalog.agent === "opencode");
  return { models, opencode, answer: (next: () => Response) => (answer = next) };
}

test("an API-key OpenCode account lists OpenRouter's tool models by name with their context", async () => {
  const { models, opencode } = await fixture({ apiKey: true });
  await models.refreshDefaults();
  const entry = { efforts: null, defaultEffort: null };
  expect((await opencode())?.models).toEqual([
    {
      id: "openrouter/google/gemini-3-pro",
      name: "Google: Gemini 3 Pro · 1M context",
      longContext: true,
      ...entry,
    },
    {
      id: "openrouter/qwen/qwen3-coder",
      name: "Qwen: Qwen3 Coder · 262K context",
      longContext: false,
      ...entry,
    },
  ]);
});

test("OpenRouter models follow the runner's probed OpenCode models", async () => {
  const { models, opencode } = await fixture({ apiKey: true, probed: true });
  await models.refreshDefaults();
  expect((await opencode())?.models.map(({ id }) => id)).toEqual([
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
  expect((await probed.opencode())?.models.map(({ id }) => id)).toEqual([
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
