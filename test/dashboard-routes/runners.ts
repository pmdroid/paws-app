import { api, type RouteEntry } from "./entry";

export const RUNNERS_ROUTES: RouteEntry[] = [
  api("GET", "/api/runners", "delegated", "src/runner-control", { sample: "/api/runners" }),
  ...["GET", "PUT", "DELETE"].map((method) =>
    api(method, "/api/runners/:id/vm-host", "canonical", "src/vm-hosts", {
      sample: "/api/runners/01JRRNNER0000000000000000A/vm-host",
      member: 403,
    }),
  ),
  ...[
    ["POST", "/api/runners/enrollments"],
    ["GET", "/api/runners/usage"],
    ["GET", "/api/runners/models"],
    ["POST", "/api/runners/:id/status"],
    ["GET", "/api/runners/:id/health"],
  ].map(([method, pattern]) =>
    api(method!, pattern!, "delegated", "src/runner-control", {
      sample: pattern!.replaceAll(":id", "01JRUNNER0000000000000000A"),
    }),
  ),
  api("GET", "/api/runners/issue-vms", "delegated", "src/issue-vm"),
  api("GET POST", "/api/runners/agent-accounts", "delegated", "src/account-management"),
  ...[
    ["GET PUT", "/api/runners/agent-accounts/payer"],
    ["PUT DELETE", "/api/runners/agent-accounts/provider-keys/:provider"],
    ["POST", "/api/runners/agent-accounts/provider-keys/:provider/check"],
    ["PUT DELETE", "/api/runners/agent-accounts/workspace/provider-keys/:provider"],
    ["POST", "/api/runners/agent-accounts/workspace/provider-keys/:provider/check"],
    ["PUT", "/api/runners/agent-accounts/:id/extra-usage"],
    ["PUT", "/api/runners/agent-accounts/:id/enabled"],
    ["DELETE", "/api/runners/agent-accounts/:id"],
    ["POST", "/api/runners/agent-accounts/:id/sign-in"],
    ["GET POST", "/api/runners/agent-accounts/:id/device"],
    ["DELETE", "/api/runners/agent-accounts/:id/credential"],
    ["PUT", "/api/runners/agent-accounts/:id/token"],
    ["POST PUT", "/api/runners/agent-accounts/:id/browser-sign-in"],
    ["POST", "/api/runners/agent-accounts/:id/notice"],
  ].map(([method, pattern]) =>
    api(method!, pattern!, "delegated", "src/account-management", {
      via: "/api/runners/agent-accounts",
    }),
  ),
];
