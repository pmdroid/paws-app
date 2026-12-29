import { openApi } from "../src/http-contract";
import { DASHBOARD_ROUTES } from "../test/dashboard-routes";

export function openApiJson() {
  const contracts = DASHBOARD_ROUTES.flatMap(({ contract }) => (contract ? [contract] : []));
  return JSON.stringify(openApi(contracts)) + "\n";
}

if (import.meta.main) await Bun.write(new URL("../openapi.json", import.meta.url), openApiJson());
