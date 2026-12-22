import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-alerts", path: "/workspace/alerts", api: statusApi() },
] satisfies Screen[];
