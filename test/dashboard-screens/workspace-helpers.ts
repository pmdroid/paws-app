import { statusApi, type Screen } from "./screen";

const path = "/workspace/helpers";
const ready = "#helper-form";
const helpers = {
  revision: 1,
  provider: "anthropic",
  model: "claude-haiku-5-5",
  limit: 10000000,
  enabled: true,
  configured: true,
  status: "ready",
  used: 25400,
};
const api = (body: object) => ({ ...statusApi(), "/api/settings/helpers": body });

export default [
  { name: "workspace-helpers", path, ready, api: api(helpers) },
  {
    name: "workspace-helpers-no-key",
    path,
    ready,
    api: api({ ...helpers, configured: false, enabled: false, status: "no-key", used: 0 }),
  },
] satisfies Screen[];
