import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-limits", path: "/workspace/limits", api: statusApi() },
] satisfies Screen[];
