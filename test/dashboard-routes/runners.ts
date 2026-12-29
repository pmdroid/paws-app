import { runnerContracts } from "../../src/runner-control";
import { vmHostContracts } from "../../src/vm-hosts";
import { api, type RouteEntry } from "./entry";

const runner = (method: string, pattern: string, contract?: RouteEntry["contract"]) =>
  api(method, pattern, "delegated", "src/runner-control", {
    sample: pattern.replaceAll(":id", "01JRUNNER0000000000000000A"),
    contract,
  });

export const RUNNERS_ROUTES: RouteEntry[] = [
  runner("GET", "/api/runners", runnerContracts.list),
  ...(["GET", "PUT", "DELETE"] as const).map((method) =>
    api(method, "/api/runners/:id/vm-host", "canonical", "src/vm-hosts", {
      sample: "/api/runners/01JRRNNER0000000000000000A/vm-host",
      member: 403,
      contract: vmHostContracts[method],
    }),
  ),
  runner("POST", "/api/runners/enrollments", runnerContracts.enroll),
  runner("GET", "/api/runners/usage"),
  runner("GET", "/api/runners/models"),
  runner("POST", "/api/runners/:id/status", runnerContracts.status),
  runner("GET", "/api/runners/:id/health"),
  runner("POST", "/api/runners/:id/repositories", runnerContracts.repositories),
  api("GET", "/api/runners/issue-vms", "delegated", "src/issue-vm"),
  api("GET POST", "/api/runners/agent-accounts", "delegated", "src/account-management"),
  ...[
    ["GET PUT", "/api/runners/agent-accounts/payer"],
    ["PUT DELETE", "/api/runners/agent-accounts/provider-keys/:provider"],
    ["PUT DELETE", "/api/runners/agent-accounts/workspace/provider-keys/:provider"],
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
