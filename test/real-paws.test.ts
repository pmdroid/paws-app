import { expect, test } from "bun:test";
import { randomInt } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { insertQueuedItem } from "../src/db";
import { requestIssueVmAwakeSteps } from "../src/issue-vm";
import { networkFor } from "../src/network";
import { createFakeExeDevApi } from "./fake-exe-dev-api";
import { tempHome } from "./helpers";
import { CURRENT_RUNNER_RELEASE } from "./pglite-fixtures";
import { EXE_DEV_TAG } from "./real/exe-dev";
import { keptPaws } from "./real/linear-command";
import { standInPaws } from "./real/issue-command";
import { assertPortFree, openRealPaws } from "./real/paws";
import { vmAccount } from "./real/vm-account";
import { answersAsPaws } from "./real/vm-command";
import { connectStandIn, standInGitHub, standInServices } from "./real/stand-ins";
import { fakeBoatAccount, SETTINGS } from "./real-boat-world";
import { waitFor } from "./wait-for";

const TAILSCALE = "tskey-client-test-secret";
const EXE_DEV = {
  provider: "exe-dev" as const,
  PAWS_REAL_EXE_DEV_KEY: "exe-dev-test-key",
  PAWS_REAL_EXE_DEV_ACCOUNT: "paws@example.test",
};

const status = {
  BackendState: "Running",
  Self: { DNSName: "paws.tail1234.ts.net.", TailscaleIPs: ["127.0.0.1"] },
};
const start = {
  networkAddress: {
    run: async () => ({ code: 0, stdout: JSON.stringify(status), stderr: "" }),
  },
};

/* Why: The services answer as their API references say. Anything else a start asks for is refused. */
function online(boat: ReturnType<typeof fakeBoatAccount>, exeDev = createFakeExeDevApi()) {
  const native = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "127.0.0.1") return native(input, init);
      if (url.hostname === "boat.dev") return boat.http(url.href, init);
      if (url.hostname === "exe.dev") return exeDev.fetch(url, init);
      if (url.hostname === "get.paws.boo")
        return new Response(`Package: paws-runner\nVersion: ${CURRENT_RUNNER_RELEASE}\n`);
      if (url.hostname !== "api.tailscale.com") return new Response(null, { status: 503 });
      if (url.pathname.endsWith("/oauth/token"))
        return Response.json({ access_token: "token", expires_in: 3600, scope: "all" });
      if (url.pathname.endsWith("/keys")) return Response.json({ id: "key", key: "tskey-auth-x" });
      return Response.json({ devices: [] });
    },
    { preconnect: native.preconnect },
  );
  return () => void (globalThis.fetch = native);
}

test("a new home becomes a Paws that asks Boat for one closed VM", async () => {
  const home = tempHome();
  const boat = fakeBoatAccount([]);
  const offline = online(boat);
  try {
    const paws = await openRealPaws({
      home,
      vms: vmAccount(SETTINGS).plugin,
      tailscaleSecret: TAILSCALE,
      env: { PAWS_RUNNER_NETWORK_PORT: String(randomInt(20_000, 32_768)) },
      start,
    });
    try {
      const { store, workspaceId, userId: memberUserId } = paws;
      expect(networkFor(store)?.settings.network).toBe("tailscale");
      const now = Date.now();
      await insertQueuedItem(store, { id: "real", now });
      const asked = await store.transaction((q) =>
        requestIssueVmAwakeSteps(q, {
          ...{ workspaceId, itemId: "real", memberUserId, provider: "boat", now },
        }),
      );
      expect(asked.ok).toBe(true);
      const creates = () =>
        boat.requests.filter(({ method, path }) => method === "POST" && path === "/sandboxes");
      await waitFor(() => creates().length > 0, {
        what: "Boat's create request",
        timeoutMs: 40_000,
      });
      expect(creates().map(({ body }) => JSON.parse(body))).toEqual([
        {
          name: `paws-${asked.ok ? asked.vm.id.toLowerCase() : ""}`,
          type: "default",
          ttlSeconds: null,
          labels: { paws: "runner" },
          network: { inbound: "boat-only", inboundAllow: [] },
        },
      ]);
    } finally {
      await paws.stop();
    }
  } finally {
    offline();
    rmSync(home, { recursive: true, force: true });
  }
}, 90_000);

test("with exe.dev chosen, a new Paws asks exe.dev for one standalone VM that the clean-up can find", async () => {
  const home = tempHome();
  const boat = fakeBoatAccount([]);
  const exeDev = createFakeExeDevApi();
  exeDev.tags = [EXE_DEV_TAG];
  const offline = online(boat, exeDev);
  const account = vmAccount(EXE_DEV);
  try {
    const paws = await openRealPaws({
      ...{ home, vms: account.plugin, tailscaleSecret: TAILSCALE, start },
      env: { PAWS_RUNNER_NETWORK_PORT: String(randomInt(20_000, 32_768)) },
    });
    try {
      const { store, workspaceId, userId: memberUserId } = paws;
      const now = Date.now();
      await insertQueuedItem(store, { id: "real", now });
      const asked = await store.transaction((q) =>
        requestIssueVmAwakeSteps(q, {
          ...{ workspaceId, itemId: "real", memberUserId, provider: "exe-dev", now },
        }),
      );
      const name = account.vmName(asked.ok ? asked.vm.id : "");
      const creates = () => exeDev.commands.filter((command) => command.startsWith("new"));
      await waitFor(() => creates().length > 0, {
        what: "exe.dev's create request",
        timeoutMs: 40_000,
      });
      expect(creates()).toEqual([
        `new --name=${name} --cpu=4 --disk=25GB --memory=8GB --standalone`,
      ]);
      expect(await account.vms()).toMatchObject([{ id: name, ours: true }]);
      expect(exeDev.keys).toEqual(new Set(["Bearer exe-dev-test-key"]));
      expect(boat.requests).toEqual([]);
    } finally {
      await paws.stop();
    }
  } finally {
    offline();
    rmSync(home, { recursive: true, force: true });
  }
}, 90_000);

test("the kept Paws opens twice with the same settings, and its agent keeps one account", async () => {
  const home = tempHome();
  const offline = online(fakeBoatAccount([]));
  const settings = {
    ...{ ...SETTINGS, PAWS_REAL_TAILSCALE_SECRET: TAILSCALE, PAWS_REAL_HOME: home },
    ...{ PAWS_REAL_LINEAR_KEY: "lin_api_test", PAWS_REAL_LINEAR_TEAM: "TEST" },
    PAWS_REAL_GITHUB_REPOSITORY: "acme/app",
    PAWS_REAL_WEBHOOK_URL: "https://paws.tail1234.ts.net",
  };
  const kept = keptPaws(settings);
  const port = () => String(randomInt(20_000, 32_768));
  const env = { ...kept.env, PAWS_PORT: "0", PAWS_WEBHOOK_PORT: port() };
  const open = (change: Partial<typeof kept> = {}) =>
    openRealPaws({ ...kept, ...change, env: { ...env, PAWS_RUNNER_NETWORK_PORT: port() }, start });
  try {
    await (await open()).stop();
    const paws = await open();
    try {
      const { accounts } = await paws.send("/api/runners/agent-accounts");
      expect(accounts).toMatchObject([{ agent: "scripted", credential: { runner: null } }]);
      const { entries } = await paws.send("/api/settings/plugins");
      const ids = entries.map(({ id }: { id: string }) => id).join(" ");
      for (const name of ["github", "linear", "boat", "tailscale"]) expect(ids).toContain(name);
    } finally {
      await paws.stop();
    }
    for (const [vms, off] of [
      [vmAccount(EXE_DEV).plugin, "boat"],
      [kept.vms, "exe-dev"],
    ] as const) {
      const switched = await open({ vms });
      const { plugins } = await switched.send("/api/settings/vm-providers").finally(switched.stop);
      const turnedOff = plugins.filter((plugin: { status: { off: boolean } }) => plugin.status.off);
      expect(turnedOff).toMatchObject([{ id: off }]);
    }
  } finally {
    offline();
    rmSync(home, { recursive: true, force: true });
  }
}, 90_000);

test("with stand-ins for Linear and GitHub, an issue still gets its VM from Boat", async () => {
  const home = tempHome();
  const boat = fakeBoatAccount([]);
  const offline = online(boat);
  const github = await standInGitHub(join(home, "github"), "1");
  const settings = { ...SETTINGS, PAWS_REAL_TAILSCALE_SECRET: TAILSCALE };
  try {
    const stand = standInPaws(settings, join(home, "paws"));
    const paws = await openRealPaws({
      ...stand,
      env: {
        ...stand.env,
        PAWS_RUNNER_NETWORK_PORT: String(randomInt(20_000, 32_768)),
        PAWS_WEBHOOK_PORT: String(randomInt(20_000, 32_768)),
      },
      start,
    });
    try {
      await connectStandIn(paws, github.fields);
      const { linear } = standInServices(paws, github.live.code);
      await linear.start({ title: "Real test run 1", description: "case: finished 1" });
      const creates = () =>
        boat.requests.filter(({ method, path }) => method === "POST" && path === "/sandboxes");
      await waitFor(() => creates().length > 0, {
        what: "Boat's create request",
        timeoutMs: 60_000,
      });
    } finally {
      await paws.stop();
    }
  } finally {
    await github.stop();
    offline();
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);

test("a taken port stops the run before it starts", () => {
  const taken = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response() });
  try {
    expect(() => assertPortFree(taken.port)).toThrow("is taken");
  } finally {
    taken.stop(true);
  }
});

test("the runner address counts as reached when its answer names Paws, as a VM checks it", async () => {
  const paws = Response.json({ service: "paws", error: "Not found." }, { status: 404 });
  const other = Response.json({ service: "other" }, { status: 200 });
  const text = new Response("ok", { status: 200 });
  expect(await answersAsPaws(paws)).toBe(true);
  expect(await answersAsPaws(other)).toBe(false);
  expect(await answersAsPaws(text)).toBe(false);
});
