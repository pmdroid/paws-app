import { localSession, statusApi, type Screen } from "./screen";

const ready = {
  "/api/settings/pull-request-ready": {
    defaults: { mode: "green_and_quiet", minutes: 10 },
    personal: null,
  },
};
export default [
  {
    name: "settings-account",
    path: "/settings/account",
    api: { ...statusApi(), ...ready },
    widths: [1440, 1024, 390],
  },
  {
    name: "settings-account-local",
    path: "/settings/account",
    api: { ...statusApi(), ...ready, "/api/auth/session": localSession },
  },
] satisfies Screen[];
