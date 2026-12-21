import { statusApi, type Screen } from "./screen";

export default [
  { name: "settings-account", path: "/settings/account", api: statusApi() },
] satisfies Screen[];
