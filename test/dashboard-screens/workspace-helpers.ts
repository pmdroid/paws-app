import { statusApi, type Screen } from "./screen";

const path = "/workspace/helpers";
const ready = "#helper-form";
const helpers = {
  revision: 1,
  provider: "north",
  label: "North",
  model: "north-small-2",
  limit: 10000000,
  enabled: true,
  status: "ready",
  used: 25400,
  providers: [
    { name: "north", label: "North", models: ["north-large-2", "north-small-2"] },
    { name: "south", label: "South", models: [] },
  ],
  withoutKey: ["East"],
};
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
      providers: [],
      withoutKey: ["North", "South"],
    }),
  },
  {
    name: "workspace-helpers-key-removed",
    path,
    ready,
    api: api({
      ...helpers,
      status: "no-key",
      providers: helpers.providers.slice(1),
      withoutKey: ["North", "East"],
    }),
  },
  {
    name: "workspace-helpers-refused",
    path,
    ready,
    api: api({ ...helpers, status: "refused" }),
  },
] satisfies Screen[];
