import { expect, test } from "bun:test";
import { boatOptions, verifyBoat } from "../scripts/verify-vm-provider-boat";

const uuid = "b".repeat(32);
const config = { token: "synthetic", org: "team_canary", hourlyUsd: 0.018, maxUsd: 1 };
function provider(
  fault?: "lost" | "mismatch" | "incomplete" | "inbound" | "retained",
  org = config.org,
) {
  let state: "missing" | "running" | "archived" = "missing";
  let sandbox: { name: string; labels: object } | undefined;
  const calls: string[] = [];
  const creates: unknown[] = [];
  const resumes: unknown[] = [];
  const missing = () => new Response(null, { status: 404 });
  return {
    calls,
    creates,
    resumes,
    async fetch(url: string, init: RequestInit) {
      expect(new Headers(init.headers).get("X-Boat-Org")).toBe(org);
      expect(init.redirect).toBe("error");
      const path = url.slice("https://boat.dev/api/v1".length);
      calls.push(`${init.method} ${path}`);
      const item = () => ({
        id: "bx_canary",
        name: sandbox?.name,
        labels: fault === "mismatch" ? {} : sandbox?.labels,
        state,
      });
      if (path === "/limits")
        return Response.json({ canStart: true, starts: { minute: { remaining: 2 } } });
      if (path.startsWith("/sandboxes?"))
        return Response.json({
          sandboxes: state === "missing" ? [] : [item()],
          pageInfo: { hasMore: fault === "incomplete" },
        });
      if (path === "/sandboxes" && init.method === "POST") {
        sandbox = JSON.parse(String(init.body));
        creates.push(sandbox);
        state = "running";
        if (fault === "lost") throw new Error("response lost");
        return Response.json({ sandbox: item() }, { status: 201 });
      }
      if (path.startsWith("/sandboxes/bx_canary/network"))
        return Response.json({
          network: {
            inbound: "boat-only",
            inboundAllow: fault === "inbound" ? ["0.0.0.0/0"] : [],
            status: "enforced",
          },
        });
      if (path === "/sandboxes/bx_canary/commands")
        return Response.json({
          exitCode: 0,
          stdout: "paws-boat-smoke-ok",
          stderr: "",
        });
      if (path === "/sandboxes/bx_canary/stop") {
        state = "archived";
        return Response.json({});
      }
      if (path === "/sandboxes/bx_canary/resume") {
        resumes.push(JSON.parse(String(init.body)));
        state = "running";
        return Response.json({});
      }
      if (path === "/sandboxes/bx_canary" && init.method === "DELETE") {
        if (fault !== "retained") state = "missing";
        return Response.json({});
      }
      if (path === "/sandboxes/bx_canary")
        return state === "missing" ? missing() : Response.json({ sandbox: item() });
      throw new Error("unexpected provider call");
    },
  };
}
function run(fake: ReturnType<typeof provider>) {
  return verifyBoat(config, { uuid, fetch: fake.fetch, report() {}, async wait() {} });
}

test("Boat defaults to a credential-free dry run", () => {
  expect(boatOptions([], {})).toBeNull();
  expect(() => boatOptions(["--live"], {})).toThrow("Explicit consent");
});
test("same actual Boat ensures wallet scope, isolation, TTL, lifecycle and exact deletion", async () => {
  const fake = provider();
  expect(await run(fake)).toEqual({ failed: null, cleanupVerified: true });
  expect(fake.creates).toEqual([
    {
      name: `paws-smoke-${uuid}`,
      type: "small",
      ttlSeconds: 600,
      noEnv: true,
      org: "team_canary",
      labels: { "paws-smoke": uuid },
      network: { inbound: "boat-only", inboundAllow: [] },
    },
  ]);
  expect(fake.resumes).toEqual([{ type: "small", ttlSeconds: 600 }]);
  // Why: Each network check sets the policy and reads it back; waking reads it before and after.
  expect(fake.calls.filter((call) => call.includes("/network"))).toHaveLength(6);
});
test("lost response finds and deletes the exact owned sandbox without repeating create", async () => {
  const fake = provider("lost");
  expect(await run(fake)).toEqual({ failed: "create", cleanupVerified: true });
  expect(fake.creates).toHaveLength(1);
  expect(fake.calls).toContain("DELETE /sandboxes/bx_canary");
});
test("incomplete inventories and foreign identities are never deleted", async () => {
  const incomplete = provider("incomplete");
  expect(await run(incomplete)).toEqual({ failed: "preflight", cleanupVerified: true });
  expect(incomplete.creates).toHaveLength(0);
  const mismatch = provider("mismatch");
  expect(await run(mismatch)).toEqual({ failed: "create", cleanupVerified: false });
  expect(mismatch.calls).not.toContain("DELETE /sandboxes/bx_canary");
});
test("open inbound policy prevents guest command or wake", async () => {
  const fake = provider("inbound");
  expect(await run(fake)).toEqual({ failed: "ready", cleanupVerified: true });
  expect(fake.calls).not.toContain("POST /sandboxes/bx_canary/commands");
  expect(fake.resumes).toHaveLength(0);
});
test("a successful delete request without provider readback fails cleanup", async () => {
  expect(await run(provider("retained"))).toEqual({ failed: null, cleanupVerified: false });
});
test("too little budget is rejected before any requests", async () => {
  const fake = provider();
  expect(
    await verifyBoat(
      { ...config, maxUsd: 0.001 },
      {
        uuid,
        fetch: fake.fetch,
        report() {},
        async wait() {},
      },
    ),
  ).toEqual({ failed: "preflight", cleanupVerified: true });
  expect(fake.calls).toEqual([]);
});

test("personal billing requires separate consent and sufficient included time and starts", async () => {
  const args = ["--live", "--org", "personal", "--hourly-usd", "0.018", "--max-usd", "0.01"];
  const env = {
    PAWS_VM_SMOKE_BOAT_TOKEN: "synthetic",
    PAWS_VM_SMOKE_CONFIRM: "create-one-disposable-vm",
    PAWS_VM_SMOKE_BOAT_WALLET: "dedicated-no-auto-top-up",
  };
  expect(() => boatOptions(args, env)).toThrow("Explicit consent");
  env.PAWS_VM_SMOKE_BOAT_WALLET = "personal-included-time";
  const personal = boatOptions(args, env)!;
  expect(() =>
    boatOptions(
      args.map((arg) => (arg === "personal" ? "team_canary" : arg)),
      env,
    ),
  ).toThrow("Explicit consent");
  const remaining = { remaining: 2 };
  const limits = {
    canStart: true,
    starts: { minute: remaining, hour: remaining, day: remaining },
    features: [{ key: "networkControls", available: true }],
    subscriptionRemainingSeconds: 1200,
  };
  async function drive(overrides: object) {
    const fake = provider(undefined, "personal");
    const result = await verifyBoat(personal, {
      uuid,
      report() {},
      async wait() {},
      async fetch(url, init) {
        if (url === "https://boat.dev/api/v1/limits?include=features") {
          expect(new Headers(init.headers).get("X-Boat-Org")).toBe("personal");
          return Response.json({ ...limits, ...overrides });
        }
        return fake.fetch(url, init);
      },
    });
    return { result, fake };
  }
  for (const refusal of [
    { features: [] },
    { subscriptionRemainingSeconds: 1199 },
    { starts: { ...limits.starts, day: { remaining: 1 } } },
  ]) {
    const { result, fake } = await drive(refusal);
    expect(result.failed).toBe("preflight");
    expect(fake.creates).toHaveLength(0);
  }
  const { result, fake } = await drive({});
  expect(result).toEqual({ failed: null, cleanupVerified: true });
  expect(fake.creates).toHaveLength(1);
  expect(fake.creates[0]).toMatchObject({ org: "personal", ttlSeconds: 600, noEnv: true });
});
