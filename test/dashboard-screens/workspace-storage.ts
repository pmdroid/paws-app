import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-storage", path: "/workspace/storage", api: statusApi() },
] satisfies Screen[];
