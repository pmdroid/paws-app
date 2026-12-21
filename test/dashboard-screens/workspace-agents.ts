import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-agents", path: "/workspace/agents", api: statusApi() },
] satisfies Screen[];
