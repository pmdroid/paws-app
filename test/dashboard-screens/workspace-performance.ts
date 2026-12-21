import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-performance", path: "/workspace/performance", api: statusApi() },
] satisfies Screen[];
