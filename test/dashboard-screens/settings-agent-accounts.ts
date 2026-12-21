import { statusApi, type Screen } from "./screen";

export default [
  { name: "settings-agent-accounts", path: "/settings/agent-accounts", api: statusApi() },
] satisfies Screen[];
