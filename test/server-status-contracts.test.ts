import { expect, test } from "bun:test";
import type { z } from "zod";
import type { DoctorCheck } from "../src/doctor";
import { send } from "../src/http-contract";
import { modelsContract, type AgentModelCatalog } from "../src/runner-models";
import { helperContracts, type HelperView } from "../src/helper-models";
import { collectContract, type Collection } from "../src/probe-collector";
import { restartContracts, type RestartState } from "../src/restart";
import { statusContracts } from "../src/server";
import { integrationContracts } from "../src/workspace";

const routes = {
  ...statusContracts,
  models: modelsContract,
  collect: collectContract,
  helpers: helperContracts.read,
  update: helperContracts.update,
  integration: integrationContracts.read,
  verify: integrationContracts.verify,
  state: restartContracts.read,
  restart: restartContracts.restart,
};
type Expected = {
  preview: { ok: boolean };
  doctor: { checks: DoctorCheck[] };
  models: { catalogs: AgentModelCatalog[] };
  collect: { message: string; collection?: Collection; itemId?: string };
  integration: {
    authority: string;
    repositories: { repository: string; teamId: string }[];
    recovery: string;
  };
  verify: { ok: true };
  helpers: HelperView;
  update: HelperView;
  state: RestartState;
  restart: RestartState;
};
type Matches<Actual extends Expected> = Actual;
type Bodies<Name extends keyof Expected> = (typeof routes)[Name]["responses"];
export type StatusReplies = Matches<{
  [Name in keyof Expected]: z.infer<Bodies<Name>[Extract<keyof Bodies<Name>, 200 | 202>]>;
}>;
const plugin = { id: "provider", label: "Provider", version: "1", checkedAt: 1 };
const check = {
  name: "test",
  ok: true,
  label: "Test",
  detail: "ready",
  fix: "setup",
  note: true,
  warn: true,
  owner: "host",
  owned: true,
  plugin,
};
const choice = { id: "id", name: "Model" };
const model = { ...choice, longContext: true, efforts: [choice], defaultEffort: "id", fast: true };
const state = { refusal: null, instance: "id", live: ["id"], working: 1 };
const helpers = {
  revision: 1,
  embeddingModel: "openai/text-embedding-3-small",
  defaultProvider: { name: "default", label: "Default" },
  enabled: true,
  provider: "provider",
  model: "id",
  label: "Test",
  limit: 10,
  used: 1,
  status: "ready",
  providers: [
    {
      embeddings: true,
      embeddingModels: ["openai/text-embedding-3-small"],
      name: "provider",
      label: "Test",
      state: "ready",
      models: ["id"],
    },
  ],
};
const candidate = {
  id: "item",
  summary: "Test",
  decidable: true,
  reason: "ready",
  breaks: [{ pull: 1 }, { commit: "head" }],
  sources: [{ source: "1", kind: "doc", url: "https://example.test", quote: "rule" }],
};
const examples = {
  setup: {
    role: "admin",
    agent: true,
    codeHost: true,
    delegated: true,
    issueVms: true,
    issueVmAllowance: true,
    vmProviders: ["host"],
    local: true,
    workspacePays: true,
    plugins: { agent: "ready", codeHost: "restart", place: "missing" },
    accountNeeds: [{ agent: "agent", type: "either", state: "missing" }],
  },
  preview: { ok: true },
  doctor: { checks: [check] },
  models: {
    catalogs: [
      { agent: "agent", models: [model], efforts: [choice], defaultModel: "id", updatedAt: 2 },
    ],
  },
  collect: {
    message: "done",
    itemId: "item",
    collection: { main: "main", id: "id", candidates: [candidate], omitted: 1 },
  },
  integration: {
    authority: "github-app-installation",
    repositories: [{ repository: "acme/repo", teamId: "team" }],
    recovery: "POST /api/workspaces/github-integration",
  },
  verify: { ok: true },
  helpers,
  update: helpers,
  state,
  restart: state,
};
for (const key of Object.keys(routes) as (keyof Expected)[]) {
  test(`server ${key} retains dashboard fields`, async () => {
    expect(await send(routes[key], key === "restart" ? 202 : 200, examples[key]).json()).toEqual(
      examples[key],
    );
  });
}
