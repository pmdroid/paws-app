import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-closeout", path: "/workspace/closeout", api: statusApi() },
] satisfies Screen[];
