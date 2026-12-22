import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-debug", path: "/workspace/debug", api: statusApi() },
] satisfies Screen[];
