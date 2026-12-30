import { statusApi, type Screen } from "./screen";

const path = "/workspace/helpers";
const ready = "#helper-form";
const helpers = {
  revision: 1,
  defaultProvider: { name: "north", label: "North" },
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
      embeddingModels: ["north-vector-1", "north-vector-2"],
      name: "north",
      label: "North",
      models: ["north-large-2", "north-small-2"],
      state: "ready",
    },
    { embeddingModels: [], name: "south", label: "South", models: [], state: "ready" },
    { embeddingModels: [], name: "east", label: "East", models: [], state: "no-key" },
    { embeddingModels: [], name: "west", label: "West", models: [], state: "provider-off" },
  ],
};
const withoutKey = (...names: string[]) =>
  helpers.providers.map((entry) => ({
    ...entry,
    ...(names.includes(entry.name) && { state: "no-key" }),
  }));
const api = (body: object) => ({ ...statusApi(), "/api/settings/helpers": body });

export default [
  { name: "workspace-helpers", path, ready, widths: [1440, 390], api: api(helpers) },
  {
    name: "workspace-helpers-default",
    path,
    ready,
    widths: [1440, 390],
    api: api({
      ...helpers,
      provider: null,
      label: null,
      model: "",
      status: "no-provider",
      used: 0,
    }),
  },
  {
    name: "workspace-helpers-missing-provider",
    path,
    ready,
    widths: [1440, 390],
    api: api({
      ...helpers,
      embeddingModel: "north-vector-2",
      status: "not-installed",
      providers: helpers.providers.slice(1),
    }),
  },
  {
    name: "workspace-helpers-restored",
    path,
    ready,
    widths: [1440, 390],
    api: api({ ...helpers, embeddingModel: "north-vector-2" }),
  },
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
