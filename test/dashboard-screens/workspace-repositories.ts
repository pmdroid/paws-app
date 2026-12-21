import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-repositories", path: "/workspace/repositories", api: statusApi() },
] satisfies Screen[];
