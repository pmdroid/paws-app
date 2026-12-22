import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-merging", path: "/workspace/merging", api: statusApi() },
] satisfies Screen[];
