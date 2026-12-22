import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-overview", path: "/workspace/overview", api: statusApi() },
] satisfies Screen[];
