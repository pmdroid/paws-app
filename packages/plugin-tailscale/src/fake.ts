import type { NetworkComputerHost } from "../../../src/plugins/api";
import {
  PAWS_RUNNER_TAG,
  TAILSCALE_API_URL,
  type TailscaleDevice,
  type TailscaleFetch,
} from "./api";

export type FakeTailscaleKey = {
  id: string;
  key: string;
  tags: string[];
  expirySeconds: number;
  preauthorized: boolean;
  ephemeral: boolean;
  reusable: boolean;
  description: string;
  deleted: boolean;
};

export type FakeTailscale = {
  fetch: TailscaleFetch;
  clientSecret: string;
  /* Why: Paths are relative to TAILSCALE_API_URL, such as "tailnet/-/keys". */
  calls: { method: string; path: string }[];
  keys: FakeTailscaleKey[];
  devices: TailscaleDevice[];
  deletedDevices: string[];
  policy: unknown;
  magicDNS: boolean;
  scopes: string[] | null;
  /* Why: Answers a path with this status instead of the fake's own answer, to test refusals. */
  refuse: Map<string, number>;
  offline: boolean;
  /* Why: What `tailscale status --json` says on the computer that runs Paws. Null when it isn't installed. */
  status: Record<string, unknown> | null;
  run: NetworkComputerHost["run"];
};

export function createFakeTailscale(options: { clientSecret?: string } = {}): FakeTailscale {
  const clientSecret = options.clientSecret ?? "tskey-client-kFake1CNTRL-fakesecretvalue";
  const clientId = /^tskey-client-([A-Za-z0-9]+)-/.exec(clientSecret)?.[1];
  let tokens = 0;
  const live = new Set<string>();
  const state: FakeTailscale = {
    clientSecret,
    calls: [],
    keys: [],
    devices: [],
    deletedDevices: [],
    policy: {
      tagOwners: { [PAWS_RUNNER_TAG]: ["autogroup:admin"] },
      grants: [
        { src: [PAWS_RUNNER_TAG], dst: ["100.64.0.1"], ip: ["tcp:8791"] },
        { src: ["autogroup:member"], dst: [PAWS_RUNNER_TAG], ip: ["*"] },
      ],
    },
    magicDNS: true,
    scopes: ["auth_keys", "devices:core", "policy_file:read", "dns:read"],
    refuse: new Map(),
    offline: false,
    status: {
      BackendState: "Running",
      Self: {
        DNSName: "Agentbox.example.ts.net.",
        TailscaleIPs: ["100.64.0.1", "fd7a:115c:a1e0::1"],
      },
      CurrentTailnet: { MagicDNSEnabled: true },
      Peer: {
        "nodekey:fake": { HostName: "someones-phone", DNSName: "someones-phone.example.ts.net." },
      },
    },
    async run(binary, args) {
      const asked = [binary, ...args].join(" ") === "tailscale status --json";
      if (!asked || state.status === null) return { code: 127, stdout: "", stderr: "" };
      return { code: 0, stdout: JSON.stringify(state.status), stderr: "" };
    },
    async fetch(input, init) {
      const url = new URL(input);
      const method = init.method ?? "GET";
      const path = url.pathname.slice(new URL(TAILSCALE_API_URL).pathname.length + 1);
      state.calls.push({ method, path });
      if (state.offline) throw new TypeError("fetch failed");
      const refused = state.refuse.get(`${method} ${path}`) ?? state.refuse.get(path);
      if (refused !== undefined) return json({ message: "refused" }, refused);
      if (method === "POST" && path === "oauth/token") {
        const body = new URLSearchParams(String(init.body));
        if (body.get("client_id") !== clientId || body.get("client_secret") !== clientSecret)
          return json({ error: "invalid_client" }, 401);
        const token = `fake-access-${++tokens}`;
        live.add(token);
        return json({
          access_token: token,
          token_type: "Bearer",
          expires_in: 3600,
          ...(state.scopes ? { scope: state.scopes.join(" ") } : {}),
        });
      }
      const bearer = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "");
      if (bearer === undefined || !live.has(bearer)) return json({ message: "unauthorized" }, 401);
      if (method === "POST" && path === "tailnet/-/keys") {
        const body = JSON.parse(String(init.body)) as {
          capabilities: { devices: { create: Omit<FakeTailscaleKey, "id" | "key"> } };
          expirySeconds: number;
          description: string;
        };
        const create = body.capabilities.devices.create;
        const id = `kFakeKey${state.keys.length + 1}CNTRL`;
        const key: FakeTailscaleKey = {
          id,
          key: `tskey-auth-${id}-minted${state.keys.length + 1}`,
          tags: create.tags,
          preauthorized: create.preauthorized,
          ephemeral: create.ephemeral,
          reusable: create.reusable,
          expirySeconds: body.expirySeconds,
          description: body.description,
          deleted: false,
        };
        state.keys.push(key);
        return json({ id, key: key.key, expires: new Date(0).toISOString() });
      }
      const keyPath = /^tailnet\/-\/keys\/([^/]+)$/.exec(path);
      if (method === "DELETE" && keyPath) {
        const key = state.keys.find((entry) => entry.id === keyPath[1]);
        if (!key) return json({ message: "not found" }, 404);
        key.deleted = true;
        return new Response(null, { status: 200 });
      }
      if (method === "GET" && path === "tailnet/-/devices") return json({ devices: state.devices });
      const devicePath = /^device\/([^/]+)$/.exec(path);
      if (method === "DELETE" && devicePath) {
        const index = state.devices.findIndex((device) => device.id === devicePath[1]);
        if (index === -1) return json({ message: "not found" }, 404);
        state.devices.splice(index, 1);
        state.deletedDevices.push(devicePath[1]!);
        return new Response(null, { status: 200 });
      }
      if (method === "GET" && path === "tailnet/-/acl") return json(state.policy);
      if (method === "GET" && path === "tailnet/-/dns/preferences")
        return json({ magicDNS: state.magicDNS });
      return json({ message: "not found" }, 404);
    },
  };
  return state;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
