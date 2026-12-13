import { api, type RouteEntry } from "./entry";

export const VM_HOSTS_ROUTES: RouteEntry[] = [
  api("GET", "/api/vm-hosts", "canonical", "src/vm-hosts", {
    sample: "/api/vm-hosts",
    member: 200,
  }),
];
