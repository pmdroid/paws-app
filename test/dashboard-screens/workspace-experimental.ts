import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-experimental", path: "/workspace/experimental", api: statusApi() },
] satisfies Screen[];
