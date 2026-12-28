import { isBoatVm } from "../src/issue-vm";
import { vmContract } from "./vm-provider-contract";
import { bundledKeyCheck } from "../src/vm-provider-checks";
import { beforeAll, describe, expect, test } from "bun:test";
import { packagedPlugin } from "./packaged-plugin";
import { createPluginRegistry, vmCapabilityProblem, vmKeyOf } from "../src/plugins";
import {
  BOAT_ENDPOINT,
  createBoat,
  createBoatPackage,
  createBoatVmPlugin,
} from "../packages/plugin-boat/src/plugin";
import { isProvisioningError } from "../src/provisioning";
import { type ExeDevFetch } from "../packages/plugin-exe-dev/src/client";

const name = "paws-boat-fixture";
const id = "bx_fixture";

type RequestLog = { path: string; method: string; body: unknown; headers: Headers };
type Kind = "bundled" | "package";
let fromPackage: typeof createBoatPackage;
beforeAll(async () => {
  fromPackage = (await packagedPlugin("boat")).default as typeof createBoatPackage;
});

function fixture(respond: (request: RequestLog) => Response, kind: Kind = "bundled") {
  const requests: RequestLog[] = [];
  const ids = new Map<string, string>();
  const fetch: ExeDevFetch = async (url, init) => {
    expect(url.startsWith(`${BOAT_ENDPOINT}/`)).toBe(true);
    const request = {
      path: url.slice(BOAT_ENDPOINT.length),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    requests.push(request);
    return respond(request);
  };
  const client = createBoat({
    fetch,
    readToken: () => "boat_fixture_key",
    lookup: (vm) => ids.get(vm) ?? null,
  });
  const plugin =
    kind === "package"
      ? fromPackage(
          {
            apiVersion: 1,
            vm: {
              readKey: async () => "boat_fixture_key",
              vmId: async (vm) => ids.get(vm) ?? null,
            },
          },
          { fetch },
        )
      : createBoatVmPlugin(
          client,
          (error) => isProvisioningError(error) && error.code === "missing",
        );
  expect(isBoatVm(plugin)).toBe(true);
  return { ids, requests, client, plugin, vm: plugin.adapter };
}

function lifecycleFixture(failure?: "unauthorized" | "quota", kind: Kind = "bundled") {
  let state = "ready";
  let deleted = false;
  return fixture(({ path, method }) => {
    if (!deleted && method === "DELETE") deleted = true;
    else if (deleted) return Response.json({}, { status: 404 });
    if (failure && method === "POST")
      return Response.json({}, { status: failure === "unauthorized" ? 401 : 402 });
    if (path === "/sandboxes" && method === "POST")
      return Response.json({ sandbox: { id } }, { status: 202 });
    if (path === "/sandboxes?limit=200") return Response.json({ sandboxes: [{ id, state }] });
    if (path === `/sandboxes/${id}/stop`) state = "archived";
    if (path === `/sandboxes/${id}/resume`) state = "ready";
    if (path === `/sandboxes/${id}/commands`)
      return Response.json({ exitCode: 0, stdout: "fixture", stderr: "" });
    if (path.startsWith(`/sandboxes/${id}/network`))
      return Response.json({
        network: { inbound: "boat-only", inboundAllow: [], status: "enforced" },
      });
    return Response.json({ sandbox: { state } });
  }, kind);
}

test("Boat exposes snapshot operations and distinguishes a plan refusal from other errors", async () => {
  const { plugin, client } = lifecycleFixture();
  expect(vmCapabilityProblem({ ...plugin, snapshots: undefined })).toContain(
    "snapshots.saveSnapshot",
  );
  const calls: string[] = [];
  client.saveSnapshot = async (vm, snapshot) => void calls.push(vm, snapshot);
  client.snapshotState = async () => "ready";
  client.listSnapshots = async (prefix) => [{ name: prefix + "one", createdAt: 12 }];
  client.deleteSnapshot = async (snapshot) => void calls.push(snapshot);
  await plugin.snapshots.saveSnapshot("source", "one");
  expect(await plugin.snapshots.snapshotState("one")).toBe("ready");
  expect(await plugin.snapshots.listSnapshots("p-")).toEqual([{ name: "p-one", createdAt: 12 }]);
  await plugin.snapshots.deleteSnapshot("old");
  expect(calls).toEqual(["source", "one", "old"]);
  expect(plugin.snapshots.isPlanRefusal({ detail: "plan_required: unavailable" })).toBe(true);
  expect(plugin.snapshots.isPlanRefusal({ detail: "please plan_required" })).toBe(false);
  expect(plugin.snapshots.isPlanRefusal(new Error("plan_required"))).toBe(false);
});

describe.each(["bundled", "package"] as const)("Boat, %s", (kind) => {
  const boat = (respond: (request: RequestLog) => Response) => fixture(respond, kind);
  test("boat registers independently and sends snapshot, sleep/wake, exec, network and delete requests", async () => {
    const { ids, requests, plugin, vm } = lifecycleFixture(undefined, kind);
    const registry = createPluginRegistry([
      { definition: plugin.definition, config: { snapshot: "bsh_fixture" } },
    ]);
    expect(registry.resolveInstalled("vm-provider", "boat")).toEqual(plugin.definition);
    expect(plugin.capabilities).toEqual({
      sleep: true,
      exec: true,
      snapshot: true,
      closeInbound: true,
      inbound: "provider-only",
    });
    expect(vmKeyOf(plugin.definition)?.label).toBe("Boat API token");
    expect(await vm.status(name)).toBe("missing");
    expect(await vm.create(name, { snapshot: "bsh_fixture" }, "stable-create")).toEqual({
      name,
      id,
    });
    ids.set(name, id);
    expect(await vm.inspect(name)).toEqual({ name, state: "running", status: "ready" });
    await vm.sleep(name);
    expect(await vm.status(name)).toBe("stopped");
    await vm.wake(name);
    expect(await vm.status(name)).toBe("running");
    expect(await vm.exec(name, "echo fixture", { timeoutMs: 2000 })).toEqual({
      exitCode: 0,
      stdout: "fixture",
      stderr: "",
    });
    await vm.closeInbound(name);
    expect(await vm.listVms()).toEqual([{ id, state: "running" }]);
    expect(await vm.delete(name)).toBe("deleted");
    ids.delete(name);
    expect(await vm.delete(name)).toBe("missing");
    expect(requests[0]?.headers.get("idempotency-key")).toBe("stable-create");
    expect(requests[0]?.body).toEqual({
      name,
      from: "bsh_fixture",
      ttlSeconds: null,
      labels: { paws: "runner" },
      network: { inbound: "boat-only", inboundAllow: [] },
    });
    expect(requests.map(({ method, path }) => [method, path])).toContainEqual([
      "PUT",
      `/sandboxes/${id}/network`,
    ]);
    expect(
      requests.find(({ method }) => method === "DELETE")?.headers.get("X-Ascii-Confirm-Delete"),
    ).toBe(id);
  });

  test("boat preserves real client authentication and plan refusal errors", async () => {
    const { ids, vm } = boat(({ method }) =>
      method === "POST"
        ? Response.json(
            { code: "trial_auto_stop_required", message: "Trial sandboxes stop." },
            { status: 403 },
          )
        : Response.json({ code: "invalid_api_key" }, { status: 401 }),
    );
    ids.set(name, id);
    await expect(vm.status(name)).rejects.toMatchObject({ code: "unauthorized", status: 401 });
    await expect(vm.listVms()).rejects.toMatchObject({ code: "unauthorized", status: 401 });
    await expect(vm.create(name, { cpu: 2, memoryGb: 4 }, "create-1")).rejects.toMatchObject({
      operation: "createVm",
      status: 403,
      message: "boat's plan does not allow turning auto-stop off; a runner VM needs that.",
    });
  });

  test("a lost delete reply leaves the recorded sandbox missing and never targets another ID", async () => {
    let deleted = false;
    const { ids, requests, vm } = boat(({ method }) => {
      if (deleted) return Response.json({}, { status: 404 });
      if (method === "DELETE") {
        deleted = true;
        throw new Error("reply lost");
      }
      return Response.json({ sandbox: { state: "ready" } });
    });
    ids.set(name, id);
    await expect(vm.delete(name)).rejects.toMatchObject({ operation: "deleteVm", code: "unknown" });
    expect(await vm.status(name)).toBe("missing");
    expect(await vm.delete(name)).toBe("missing");
    expect(requests.map(({ method, path }) => [method, path])).toEqual([
      ["DELETE", `/sandboxes/${id}`],
      ["GET", `/sandboxes/${id}`],
      ["DELETE", `/sandboxes/${id}`],
    ]);
    for (const request of requests.filter((r) => r.method === "DELETE"))
      expect(request.headers.get("X-Ascii-Confirm-Delete")).toBe(id);
  });

  test("a quota refusal retains the retry delay and redacts the provider's key echo", async () => {
    const { requests, vm } = boat(() =>
      Response.json(
        { code: "quota_exceeded", message: "limit for boat_fixture_key" },
        { status: 429, headers: { "retry-after": "35" } },
      ),
    );
    await expect(vm.create(name, { snapshot: "bsh_fixture" }, "once")).rejects.toMatchObject({
      operation: "createVm",
      code: "rate_limited",
      status: 429,
      retryAfterMs: 35_000,
      detail: "quota_exceeded: limit for [redacted]",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      network: { inbound: "boat-only", inboundAllow: [] },
    });
  });

  test.each([
    [401, "invalid_api_key", "missing, invalid or expired"],
    [403, "forbidden", "permission to read the network policy"],
    [403, "plan_required", "plan has no network controls"],
  ] as const)("a %s %s refusal stops wake before resume", async (status, code, detail) => {
    const { ids, requests, vm } = boat(() => Response.json({ code }, { status }));
    ids.set(name, id);
    await expect(vm.wake(name)).rejects.toMatchObject({
      operation: "closeInbound",
      status,
      code: "unauthorized",
      message: expect.stringContaining(detail),
    });
    expect(requests.map((r) => r.method)).toEqual(["GET"]);
  });

  test("boat refuses a provider response that leaves an inbound exception", async () => {
    const { ids, vm } = boat(() =>
      Response.json({
        network: { inbound: "boat-only", inboundAllow: ["192.0.2.1/32"], status: "enforced" },
      }),
    );
    ids.set(name, id);
    await expect(vm.closeInbound(name)).rejects.toMatchObject({
      operation: "closeInbound",
      code: "invalid_response",
    });
  });

  test.each(["omitted before", "nonempty before", "nonempty after"])(
    "Boat rejects an unsafe or unverified inbound policy: %s",
    async (phase) => {
      let resumed = false;
      const { ids, requests, vm } = boat(({ method, path }) => {
        if (method === "POST" && path.endsWith("/resume")) {
          resumed = true;
          return Response.json({ ok: true }, { status: 202 });
        }
        expect(method).toBe("GET");
        expect(path).toBe(`/sandboxes/${id}/network?include=inboundAllow`);
        const allow =
          phase === "omitted before"
            ? {}
            : { inboundAllow: phase === "nonempty before" || resumed ? ["192.0.2.1/32"] : [] };
        return Response.json({ network: { inbound: "boat-only", ...allow, status: "enforced" } });
      });
      ids.set(name, id);
      await expect(vm.wake(name)).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests.map(({ method }) => method)).toEqual(
        phase === "nonempty after" ? ["GET", "POST", "GET"] : ["GET"],
      );
    },
  );

  test("Boat verifies the live firewall before starting the shared installer and reports progress", async () => {
    const steps: string[] = [];
    const { vm: adapter, ids } = boat(({ path }) => {
      expect(path).toEndWith("/network?include=inboundAllow");
      steps.push("firewall");
      return Response.json({
        network: { inbound: "boat-only", inboundAllow: [], status: "enforced" },
      });
    });
    expect(adapter.bootstrap.kind).toBe("remote-exec");
    ids.set(name, id);
    let now = 0;
    await adapter.bootstrap.install({
      name,
      deadlineAt: 10_000,
      now: () => now,
      wait: async (ms) => {
        now += ms;
      },
      assertCurrent: async () => {},
      begin: async () => {
        steps.push("begin");
        return "started";
      },
      inspect: async () => {
        steps.push("poll");
        return "succeeded";
      },
      reporter: {
        report: async (event) => {
          steps.push(event.stage);
        },
      },
    });
    expect(steps).toEqual(["firewall", "installing_runner", "begin", "poll", "waiting_for_runner"]);
  });

  test.each(["firewall", "abandoned", "timed out"])(
    "Boat does not continue installation when it is %s",
    async (failure) => {
      let began = false;
      let inspected = false;
      let now = 0;
      const { vm, ids } = boat(() =>
        Response.json({
          network: {
            inbound: "boat-only",
            inboundAllow: failure === "firewall" ? ["192.0.2.1/32"] : [],
            status: "enforced",
          },
        }),
      );
      ids.set(name, id);
      await expect(
        vm.bootstrap.install({
          name,
          deadlineAt: 10,
          now: () => now,
          wait: async (ms) => {
            now += ms;
          },
          assertCurrent: async () => {
            if (failure === "abandoned") throw new Error("Abandoned create claim.");
          },
          begin: async () => {
            began = true;
            return "started";
          },
          inspect: async () => {
            inspected = true;
            return "succeeded";
          },
        }),
      ).rejects.toThrow();
      expect(began).toBe(failure === "timed out");
      expect(inspected).toBe(false);
    },
  );

  test.each([true, false])(
    "Boat prepares the guest only with verified inbound policy (%s)",
    async (safe) => {
      const { vm, ids, requests } = boat(({ path, body }) => {
        if (path.endsWith("/network?include=inboundAllow"))
          return Response.json({
            network: {
              inbound: "boat-only",
              inboundAllow: safe ? [] : ["192.0.2.1/32"],
              status: "enforced",
            },
          });
        expect(path).toEndWith("/commands");
        expect(body).toMatchObject({ command: expect.stringContaining("sysctl") });
        return Response.json({ exitCode: 0, stdout: "", stderr: "" });
      });
      ids.set(name, id);
      if (safe) await vm.bootstrap.prepare(name, 30_000);
      else await expect(vm.bootstrap.prepare(name, 30_000)).rejects.toThrow();
      expect(requests.some(({ path }) => path.endsWith("/commands"))).toBe(safe);
    },
  );

  vmContract("boat", (failure) => {
    const { plugin, ids } = lifecycleFixture(failure, kind);
    return {
      plugin,
      name,
      spec: { snapshot: "bsh_fixture" },
      remember(sandboxId) {
        ids.set(name, sandboxId);
      },
      check: () => bundledKeyCheck(plugin)(new AbortController().signal),
    };
  });
});
