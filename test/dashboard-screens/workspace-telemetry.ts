import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-telemetry", path: "/workspace/telemetry", api: statusApi() },
] satisfies Screen[];
