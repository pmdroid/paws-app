import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-item-limits", path: "/workspace/item-limits", api: statusApi() },
] satisfies Screen[];
