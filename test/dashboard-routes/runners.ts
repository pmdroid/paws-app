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
    ["POST", "/api/runners/coding-agents/update-all"],
    ["POST", "/api/runners/:id/coding-agents/:agent/update"],
    ["POST", "/api/runners/:id/status"],
    ["GET", "/api/runners/:id/health"],
    ["PUT", "/api/runners/:id/concurrency"],
    ["PUT", "/api/runners/:id/repositories"],
    ["GET PUT", "/api/runners/:id/policy"],
    ["POST", "/api/runners/:id/fix-slots"],
    ["PUT", "/api/runners/:id/priority"],
    ["POST", "/api/runners/:id/sessions/move"],
    ["POST", "/api/runners/:id/sessions/:session/move"],
    ["GET", "/api/runners/vm"],
    ["POST", "/api/runners/vm"],
    ["POST", "/api/runners/vm/delete"],
    ["POST", "/api/runners/vm/retry"],
    ["POST", "/api/runners/vm/pool"],
    ["GET", "/api/runners/vm/pools"],
  ].map(([method, pattern]) =>
    api(method!, pattern!, "delegated", "src/runner-control", {
      sample: pattern!.replaceAll(":id", "01JRUNNER0000000000000000A"),
    }),
  ),
  api("GET", "/api/runners/issue-vms", "delegated", "src/issue-vm"),
  api("GET POST", "/api/runners/agent-accounts", "delegated", "src/account-management"),
  ...[
    ["PUT", "/api/runners/agent-accounts/order"],
    ["GET PUT", "/api/runners/agent-accounts/payer"],
    ["GET POST", "/api/runners/agent-accounts/workspace-keys"],
    ["PUT DELETE", "/api/runners/agent-accounts/workspace-keys/:agent"],
    ["PUT", "/api/runners/agent-accounts/:id/extra-usage"],
    ["PUT", "/api/runners/agent-accounts/:id/enabled"],
    ["PATCH DELETE", "/api/runners/agent-accounts/:id"],
    ["POST", "/api/runners/agent-accounts/:id/sign-in"],
    ["GET POST", "/api/runners/agent-accounts/:id/device"],
    ["DELETE", "/api/runners/agent-accounts/:id/credential"],
    ["PUT", "/api/runners/agent-accounts/:id/token"],
    ["PUT", "/api/runners/agent-accounts/:id/api-key"],
    ["POST PUT", "/api/runners/agent-accounts/:id/google-sign-in"],
    ["POST", "/api/runners/agent-accounts/:id/google-terms"],
  ].map(([method, pattern]) =>
    api(method!, pattern!, "delegated", "src/account-management", {
      via: "/api/runners/agent-accounts",
    }),
  ),
];
