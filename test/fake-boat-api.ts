import { BOAT_ENDPOINT } from "../packages/plugin-boat/src/plugin";

export const BOAT_SANDBOX = "bx_fixture";

/* Why: Answers Boat's HTTP API for one VM, so a built package can use it through the global fetch. */
export function createFakeBoatApi(state: "ready" | "archived" = "ready") {
  const api = {
    state,
    deleted: false,
    allow: [] as string[],
    keys: new Set<string>(),
    calls: [] as string[],
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const url = String(input);
      if (!url.startsWith(BOAT_ENDPOINT)) throw new Error(`Unexpected request to ${url}`);
      const path = url.slice(BOAT_ENDPOINT.length);
      api.calls.push(`${init?.method ?? "GET"} ${path}`);
      api.keys.add(new Headers(init?.headers).get("authorization") ?? "");
      if (init?.method === "POST" && path === "/sandboxes") {
        api.deleted = false;
        return Response.json({ sandbox: { id: BOAT_SANDBOX } }, { status: 202 });
      }
      if (api.deleted || !path.startsWith(`/sandboxes/${BOAT_SANDBOX}`))
        return Response.json({}, { status: 404 });
      if (init?.method === "DELETE") api.deleted = true;
      if (path.endsWith("/stop")) api.state = "archived";
      if (path.endsWith("/resume")) api.state = "ready";
      if (path.endsWith("/commands")) return Response.json({ exitCode: 0, stdout: "", stderr: "" });
      if (path.includes("/network"))
        return Response.json({
          network: { inbound: "boat-only", inboundAllow: api.allow, status: "enforced" },
        });
      return Response.json({ sandbox: { id: BOAT_SANDBOX, state: api.state } });
    },
  };
  return api;
}
