import { describe, expect, test } from "bun:test";
import { ProvisioningError, type ProvisioningErrorCode, type VmState } from "../src/provisioning";
import { type ExeDevFetch } from "../packages/plugin-exe-dev/src/client";
import { BOAT_ENDPOINT, createBoat, hasBoatCode } from "../packages/plugin-boat/src/plugin";

const TOKEN = "boat_fake-test-key-0123456789";
const ID = "bx_a1b2c3d4";

type Sent = { url: string; method: string; body: unknown; headers: Headers };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function client(
  respond: (sent: Sent) => Response | Promise<Response>,
  options: { token?: string | null; ids?: Record<string, string> } = {},
) {
  const sent: Sent[] = [];
  const slept: number[] = [];
  let clock = 0;
  const fetch: ExeDevFetch = async (url, init) => {
    const entry = {
      url,
      method: String(init.method),
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      headers: new Headers(init.headers),
    };
    sent.push(entry);
    return respond(entry);
  };
  const ids = options.ids ?? { "ada-paws": ID };
  const boat = createBoat({
    fetch,
    readToken: () => (options.token === undefined ? TOKEN : options.token),
    lookup: (name) => ids[name] ?? null,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
  return { boat, sent, slept };
}

async function failure(promise: Promise<unknown>): Promise<ProvisioningError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ProvisioningError);
  return error as ProvisioningError;
}

const created = (id = ID) =>
  json(
    {
      ok: true,
      type: "sandbox.created",
      status: "provisioning",
      ttlSeconds: null,
      sandbox: { id, name: "ada-paws", state: "provisioning" },
    },
    202,
  );

describe("boat client", () => {
  test("create sends auto-stop off, the type for the size and the key as Idempotency-Key", async () => {
    const { boat, sent } = client(() => created());
    expect(await boat.createVm("ada-paws", { cpu: 8, memoryGb: 16 }, { key: "row-1" })).toEqual({
      name: "ada-paws",
      id: ID,
    });
    await boat.createVm("ada-paws", { cpu: 8, memoryGb: 16 }, { key: "row-1" });
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      expect(request.url).toBe(`${BOAT_ENDPOINT}/sandboxes`);
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(request.headers.get("idempotency-key")).toBe("row-1");
      expect(request.body).toEqual({
        name: "ada-paws",
        type: "large",
        ttlSeconds: null,
        labels: { paws: "runner" },
        network: { inbound: "boat-only", inboundAllow: [] },
      });
    }
  });

  test("each size maps to its boat type, and a missing size is default", async () => {
    const { boat, sent } = client(() => created());
    const sizes = [
      undefined,
      { cpu: 2, memoryGb: 4 },
      { cpu: 4, memoryGb: 8 },
      { cpu: 16, memoryGb: 32 },
    ];
    for (const size of sizes) await boat.createVm("ada-paws", size, { key: "k" });
    expect(sent.map((request) => (request.body as { type: string }).type)).toEqual([
      "default",
      "small",
      "default",
      "xlarge",
    ]);
  });

  test("a 6 vCPU size is refused without a request", async () => {
    const { boat, sent } = client(() => created());
    const error = await failure(boat.createVm("ada-paws", { cpu: 6, memoryGb: 12 }, { key: "k" }));
    expect(error.message).toBe("boat has no 6 vCPU / 12 GB size. Use 2/4, 4/8, 8/16 or 16/32.");
    expect(sent).toHaveLength(0);
  });

  test("a plan that refuses auto-stop off fails the create without a retry", async () => {
    const { boat, sent } = client(() =>
      json({ ok: false, code: "trial_auto_stop_required", message: "Trial sandboxes stop." }, 403),
    );
    const error = await failure(boat.createVm("ada-paws", undefined, { key: "k" }));
    expect(error.message).toBe(
      "boat's plan does not allow turning auto-stop off; a runner VM needs that.",
    );
    expect(error.detail).toBe("trial_auto_stop_required: Trial sandboxes stop.");
    expect(sent).toHaveLength(1);
  });

  test("each boat state maps to a VM state", async () => {
    const states: Record<string, VmState> = {
      ready: "running",
      idle: "running",
      running: "running",
      init: "starting",
      provisioning: "starting",
      provisioned: "starting",
      cloning: "starting",
      archiving: "stopping",
      archived: "stopped",
      error: "error",
      cancelled: "error",
      melting: "unknown",
    };
    for (const [state, expected] of Object.entries(states)) {
      const { boat, sent } = client(() => json({ ok: true, sandbox: { id: ID, state } }));
      expect(await boat.getVm("ada-paws")).toEqual({
        name: "ada-paws",
        status: state,
        state: expected,
      });
      expect(sent[0]?.url).toBe(`${BOAT_ENDPOINT}/sandboxes/${ID}`);
      expect(sent[0]?.method).toBe("GET");
    }
  });

  test("a VM without a boat id, or a 404, is missing", async () => {
    const { boat, sent } = client(() => json({ code: "not_found", message: "No sandbox." }, 404));
    expect((await failure(boat.getVm("bob-paws"))).code).toBe("missing");
    expect(sent).toHaveLength(0);
    expect((await failure(boat.getVm("ada-paws"))).code).toBe("missing");
    expect(await boat.deleteVm("bob-paws")).toBe("missing");
    expect(await boat.deleteVm("ada-paws")).toBe("missing");
  });

  test("exec returns the exit code and output, with the timeout in seconds", async () => {
    const { boat, sent } = client(() =>
      json({ ok: true, exitCode: 3, stdout: "out\n", stderr: "err\n", timedOut: false }),
    );
    expect(await boat.execVm("ada-paws", "echo hi", { timeoutMs: 25_500 })).toEqual({
      exitCode: 3,
      stdout: "out\n",
      stderr: "err\n",
    });
    await boat.execVm("ada-paws", "echo hi", { timeoutMs: 1 });
    await boat.execVm("ada-paws", "echo hi", { timeoutMs: 3_600_000 });
    expect(sent[0]?.url).toBe(`${BOAT_ENDPOINT}/sandboxes/${ID}/commands`);
    expect(sent.map((request) => request.body)).toEqual([
      { command: "echo hi", timeoutSeconds: 26 },
      { command: "echo hi", timeoutSeconds: 1 },
      { command: "echo hi", timeoutSeconds: 600 },
    ]);
  });

  test("a timed-out command raises timeout", async () => {
    const { boat } = client(() =>
      json({ ok: true, exitCode: null, stdout: "", stderr: "", timedOut: true }),
    );
    expect((await failure(boat.execVm("ada-paws", "sleep 900"))).code).toBe("timeout");
  });

  test("delete sends the confirm header with the id", async () => {
    const { boat, sent } = client(() => json({ ok: true }, 202));
    expect(await boat.deleteVm("ada-paws")).toBe("deleted");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("DELETE");
    expect(sent[0]?.url).toBe(`${BOAT_ENDPOINT}/sandboxes/${ID}`);
    expect(sent[0]?.headers.get("x-ascii-confirm-delete")).toBe(ID);
  });

  test("HTTP errors map to provisioning codes and no error text carries the key", async () => {
    const cases: [number, string, ProvisioningErrorCode][] = [
      [401, "unauthorized", "unauthorized"],
      [403, "machine_class_plan_required", "unauthorized"],
      [404, "not_found", "missing"],
      [409, "sandbox_not_ready", "conflict"],
      [429, "rate_limited", "rate_limited"],
      [503, "service_unavailable", "unknown"],
    ];
    for (const [status, code, expected] of cases) {
      const { boat } = client(() =>
        json({ ok: false, code, message: `Refused key ${TOKEN}.` }, status),
      );
      const error = await failure(boat.execVm("ada-paws", "true"));
      expect(error.code).toBe(expected);
      expect(error.status).toBe(status);
      expect(error.detail).toBe(`${code}: Refused key [redacted].`);
      expect(`${error.message} ${error.detail}`).not.toContain(TOKEN);
    }
  });

  test("a missing key is no_token, before any request", async () => {
    const { boat, sent } = client(() => created(), { token: null });
    expect((await failure(boat.createVm("ada-paws", undefined, { key: "k" }))).code).toBe(
      "no_token",
    );
    expect(sent).toHaveLength(0);
  });

  test("create from a saved snapshot sends from, and the type only for a given size", async () => {
    const { boat, sent } = client(() => created());
    await boat.createVm("ada-paws", undefined, { key: "row-2", from: "paws-issue-vm" });
    await boat.createVm("ada-paws", { cpu: 2, memoryGb: 4 }, { key: "row-3", from: "bsh_abc123" });
    expect(sent[0]?.body).toEqual({
      name: "ada-paws",
      from: "paws-issue-vm",
      ttlSeconds: null,
      labels: { paws: "runner" },
      network: { inbound: "boat-only", inboundAllow: [] },
    });
    expect(sent[1]?.body).toMatchObject({ type: "small", from: "bsh_abc123" });
    const refused = await failure(boat.createVm("ada-paws", undefined, { key: "k", from: "a b" }));
    expect(refused.code).toBe("invalid_name");
    expect(sent).toHaveLength(2);
  });

  test("stop and resume post to the sandbox's id", async () => {
    const { boat, sent } = client(() => json({ ok: true, status: "archiving" }, 202));
    await boat.stopVm("ada-paws");
    await boat.resumeVm("ada-paws");
    expect(sent.map((request) => `${request.method} ${request.url}`)).toEqual([
      `POST ${BOAT_ENDPOINT}/sandboxes/${ID}/stop`,
      `POST ${BOAT_ENDPOINT}/sandboxes/${ID}/resume`,
    ]);
    expect((await failure(boat.stopVm("other-vm"))).code).toBe("missing");
  });

  test("Retry-After, or the body's wait, is kept on the error", async () => {
    const limited = client(
      () =>
        new Response(JSON.stringify({ ok: false, code: "rate_limited" }), {
          status: 429,
          headers: { "retry-after": "12" },
        }),
    );
    const error = await failure(limited.boat.resumeVm("ada-paws"));
    expect(error.code).toBe("rate_limited");
    expect(error.retryAfterMs).toBe(12_000);
    const busy = client(() => json({ ok: false, retryAfterSeconds: 2.5 }, 503));
    expect((await failure(busy.boat.createVm("ada-paws"))).retryAfterMs).toBe(2_500);
    const plain = client(() => json({ ok: false, code: "not_found" }, 404));
    expect((await failure(plain.boat.stopVm("ada-paws"))).retryAfterMs).toBeNull();
  });

  test("a saved snapshot is made, read, listed and deleted by name", async () => {
    let status = 200;
    const { boat, sent } = client((r) => {
      if (status !== 200) return json({ ok: false, code: "snapshot_not_found" }, status);
      if (r.url.includes("namePrefix"))
        return json({
          ok: true,
          snapshots: [{ name: "paws-runner-a", createdAt: "2026-12-25T00:00:00Z" }],
        });
      return json({ ok: true, snapshot: { name: "paws-runner-a", status: "saving" } });
    });
    await boat.saveSnapshot("ada-paws", "paws-runner-a");
    expect(await boat.snapshotState("paws-runner-a")).toBe("saving");
    expect(await boat.listSnapshots("paws-runner-")).toEqual([
      { name: "paws-runner-a", createdAt: Date.parse("2026-12-25T00:00:00Z") },
    ]);
    await boat.deleteSnapshot("paws-runner-a");
    expect(sent.map((r) => [r.method, r.url, r.body])).toEqual([
      ["POST", `${BOAT_ENDPOINT}/saved-snapshots`, { sandboxId: ID, name: "paws-runner-a" }],
      ["GET", `${BOAT_ENDPOINT}/saved-snapshots/paws-runner-a`, undefined],
      ["GET", `${BOAT_ENDPOINT}/saved-snapshots?namePrefix=paws-runner-`, undefined],
      ["DELETE", `${BOAT_ENDPOINT}/saved-snapshots/paws-runner-a`, undefined],
    ]);
    status = 404;
    expect(await boat.snapshotState("paws-runner-a")).toBe("missing");
    await boat.deleteSnapshot("paws-runner-a");
    expect((await failure(boat.saveSnapshot("ada-paws", "Bad/Name"))).code).toBe("invalid_name");
  });

  test("a save that is already running counts as started, and a plan refusal is kept", async () => {
    const running = client(() => json({ ok: false, code: "save_in_progress" }, 409));
    await running.boat.saveSnapshot("ada-paws", "paws-runner-a");
    const refused = client(() => json({ ok: false, code: "plan_required" }, 403));
    const error = await failure(refused.boat.saveSnapshot("ada-paws", "paws-runner-a"));
    expect(hasBoatCode(error, "plan_required")).toBe(true);
  });

  test("a build VM is created with an automatic stop", async () => {
    const { boat, sent } = client(() => json({ ok: true, sandbox: { id: ID } }, 201));
    await boat.createVm("ada-paws", undefined, { key: "k", ttlSeconds: 3_600 });
    expect(sent[0]?.body).toMatchObject({ ttlSeconds: 3_600 });
  });

  const policy = (status: string, code = 200) =>
    json({ ok: true, type: "network.updated", network: { inbound: "boat-only", status } }, code);

  test("closing inbound sends boat-only and is done on 200", async () => {
    const { boat, sent, slept } = client(() => policy("enforced"));
    await boat.closeInbound("ada-paws");
    expect(sent.map((r) => [r.method, r.url, r.body])).toEqual([
      [
        "PUT",
        `${BOAT_ENDPOINT}/sandboxes/${ID}/network`,
        { inbound: "boat-only", inboundAllow: [] },
      ],
    ]);
    expect(slept).toEqual([]);
  });

  test("a 202 polls the policy every 5 s until it is enforced", async () => {
    const reads = ["pending", "enforced"];
    const { boat, sent, slept } = client((r) =>
      r.method === "PUT" ? policy("pending", 202) : policy(reads.shift() ?? "enforced"),
    );
    await boat.closeInbound("ada-paws");
    expect(sent.map((r) => r.method)).toEqual(["PUT", "GET", "GET"]);
    expect(slept).toEqual([5_000, 5_000]);
  });

  test("a 200 that still reports pending keeps polling until enforced", async () => {
    const { boat, sent, slept } = client((r) =>
      r.method === "PUT" ? policy("pending") : policy("enforced"),
    );
    await boat.closeInbound("ada-paws");
    expect(sent.map((r) => r.method)).toEqual(["PUT", "GET"]);
    expect(slept).toEqual([5_000]);
  });

  test("a policy still pending after 60 s fails as a timeout", async () => {
    const { boat, slept } = client((r) => policy("pending", r.method === "PUT" ? 202 : 200));
    const error = await failure(boat.closeInbound("ada-paws"));
    expect(error.code).toBe("timeout");
    expect(error.message).toContain("could not close inbound access for ada-paws");
    expect(slept).toHaveLength(12);
  });

  test.each([
    ["plan_required", "the plan has no network controls.", 403],
    ["forbidden", "the boat key may lack network.write (forbidden).", 403],
    ["unauthorized", "the boat key is missing, invalid or expired (unauthorized).", 401],
  ])("a refusal %s names the cause", async (code, cause, status = 403) => {
    const { boat } = client(() => json({ ok: false, code, message: "No." }, status));
    const error = await failure(boat.closeInbound("ada-paws"));
    expect(error.operation).toBe("closeInbound");
    expect(error.code).toBe("unauthorized");
    expect(error.message).toBe(`boat refused to close inbound access for ada-paws: ${cause}`);
  });
});
