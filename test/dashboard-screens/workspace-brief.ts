import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-brief", path: "/workspace/brief", api: statusApi() },
] satisfies Screen[];
