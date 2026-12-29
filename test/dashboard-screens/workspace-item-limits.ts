import { statusApi, type Screen } from "./screen";

const api = {
  ...statusApi(),
  "/api/settings/item-limits": { saved: { turns: 20, spendUsd: 100 } },
};
const ready = "#item-limit-turns";

export default [
  { name: "workspace-item-limits", path: "/workspace/item-limits", api, ready },
] satisfies Screen[];
