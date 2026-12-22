import { statusApi, type Screen } from "./screen";

export default [
  { name: "workspace-webhooks", path: "/workspace/webhooks", api: statusApi() },
] satisfies Screen[];
