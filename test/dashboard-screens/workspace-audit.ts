import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-audit", path: "/workspace/audit", api: statusApi() },
] satisfies Screen[];
