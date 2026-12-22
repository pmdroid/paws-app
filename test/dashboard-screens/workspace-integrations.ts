import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-integrations", path: "/workspace/integrations", api: statusApi() },
] satisfies Screen[];
