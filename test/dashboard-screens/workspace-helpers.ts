import { statusApi, type Screen } from "./screen";

const path = "/workspace/helpers";
const ready = "#helper-form";
const helpers = {
  revision: 1,
  provider: "north",
  label: "North",
  model: "north-small-2",
  embeddingModel: null,
  limit: 10000000,
  enabled: true,
  status: "ready",
  used: 25400,
  providers: [
    {
      embeddings: true,
      name: "north",
      label: "North",
      models: ["north-large-2", "north-small-2"],
      state: "ready",
    },
    { embeddings: true, name: "south", label: "South", models: [], state: "ready" },
    { embeddings: true, name: "east", label: "East", models: [], state: "no-key" },
    { embeddings: true, name: "west", label: "West", models: [], state: "provider-off" },
  ],
};
const withoutKey = (...names: string[]) =>
  helpers.providers.map((entry) => ({
    ...entry,
    ...(names.includes(entry.name) && { state: "no-key" }),
  }));
const api = (body: object) => ({ ...statusApi(), "/api/settings/helpers": body });

export default [
  { name: "workspace-helpers", path, ready, api: api(helpers) },
  {
    name: "workspace-helpers-no-key",
    path,
    ready,
    api: api({
      ...helpers,
      ...{ provider: null, label: null, model: "", status: "no-provider", used: 0 },
      providers: withoutKey("north", "south"),
    }),
  },
  {
    name: "workspace-helpers-key-removed",
    path,
    ready,
    api: api({
      ...helpers,
      status: "no-key",
      providers: withoutKey("north"),
    }),
  },
  {
    name: "workspace-helpers-refused",
    path,
    ready,
    api: api({ ...helpers, status: "refused" }),
  },
] satisfies Screen[];
