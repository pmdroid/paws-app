import { localSession, statusApi, type Screen } from "./screen";

export default [
  {
    name: "settings-account",
    path: "/settings/account",
    api: statusApi(),
    widths: [1440, 1024, 390],
  },
  {
    name: "settings-account-local",
    path: "/settings/account",
    api: { ...statusApi(), "/api/auth/session": localSession },
  },
] satisfies Screen[];
