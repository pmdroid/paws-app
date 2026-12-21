import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-members", path: "/workspace/members", api: statusApi() },
] satisfies Screen[];
