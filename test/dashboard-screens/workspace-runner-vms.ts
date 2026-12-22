import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-runner-vms", path: "/workspace/runner-vms", api: statusApi() },
] satisfies Screen[];
