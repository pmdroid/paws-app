import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-issue-vms", path: "/workspace/issue-vms", api: statusApi() },
] satisfies Screen[];
