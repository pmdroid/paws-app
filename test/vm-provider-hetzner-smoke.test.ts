import { expect, test } from "bun:test";
import { options, verifyHetzner } from "../scripts/verify-vm-provider-hetzner";

const uuid = "a".repeat(32);
const config = { firewallId: 1, token: "synthetic", maxMonthlyEur: 10 };
const price = (gross: string) => ({ location: "fsn1", price_monthly: { gross } });

function provider(fault?: "lost-reply" | "foreign" | "ip-retained" | "over-budget") {
  const calls: string[] = [];
  let state: "missing" | "off" | "running" = "missing";
  let request: { name: string; labels: Record<string, string> } | undefined;
  const server = () => ({
    id: 42,
    name: request?.name,
    status: state,
    private_net: [],
    labels: fault === "foreign" ? { foreign: "true" } : request?.labels,
    public_net: { firewalls: [{ id: 1, status: "applied" }], ipv4: { id: 81 }, ipv6: { id: 82 } },
  });
  return {
    calls,
    async fetch(url: string, init: RequestInit) {
      const path = url.slice("https://api.hetzner.cloud/v1".length);
      calls.push(`${init.method} ${path}`);
      const missing = () => new Response(null, { status: 404 });
      if (path === "/pricing")
        return Response.json({
          pricing: {
            currency: "EUR",
            server_types: [
              { name: "cx23", prices: [price(fault === "over-budget" ? "15.00" : "3.00")] },
            ],
            primary_ips: [
              { type: "ipv4", prices: [price("1.00")] },
              { type: "ipv6", prices: [price("0.00")] },
            ],
          },
        });
      if (path === "/firewalls/1") return Response.json({ firewall: { id: 1, rules: [] } });
      if (path === "/servers?per_page=1" || path.startsWith("/servers?name="))
        return Response.json({ servers: state === "missing" ? [] : [server()] });
      if (path === "/primary_ips?per_page=1")
        return Response.json({ primary_ips: state === "missing" ? [] : [{ id: 81 }, { id: 82 }] });
      if (path.startsWith("/primary_ips/")) {
        const ip = Number(path.split("/").at(-1));
        return state === "missing" && !(fault === "ip-retained" && ip === 81)
          ? missing()
          : Response.json({ primary_ip: { id: ip, assignee_id: 42, auto_delete: true } });
      }
      if (path === "/servers" && init.method === "POST") {
        request = JSON.parse(String(init.body));
        state = "off";
        if (fault === "lost-reply") throw new Error("lost create response");
        return Response.json({ server: server() });
      }
      if (path === "/servers/42" && init.method === "DELETE") {
        state = "missing";
        return Response.json({ action: {} });
      }
      if (path === "/servers/42")
        return state === "missing" ? missing() : Response.json({ server: server() });
      if (path === "/servers/42/actions/poweron") {
        state = "running";
        return Response.json({ action: {} });
      }
      if (path === "/servers/42/actions/shutdown") {
        state = "off";
        return Response.json({ action: {} });
      }
      throw new Error("unexpected provider call");
    },
  };
}

function run(fake: ReturnType<typeof provider>) {
  return verifyHetzner(config, { fetch: fake.fetch, report() {}, async wait() {}, uuid });
}

test("defaults to dry run without requiring credentials", () => {
  expect(options([], {})).toBeNull();
  expect(() => options(["--live"], {})).toThrow("PAWS_VM_SMOKE_CONFIRM");
});

test("runs the actual adapter, verifies both addresses before boot and after deletion", async () => {
  const fake = provider();
  expect(await run(fake)).toEqual({ failure: null, cleanupVerified: true });
  expect(fake.calls.indexOf("GET /primary_ips/82")).toBeLessThan(
    fake.calls.indexOf("POST /servers/42/actions/poweron"),
  );
  expect(fake.calls.filter((call) => call === "POST /servers/42/actions/poweron")).toHaveLength(2);
  expect(fake.calls.at(-1)).toBe("GET /primary_ips?per_page=1");
});

test("reconciles a lost create by exact identity, never retries or boots it", async () => {
  const fake = provider("lost-reply");
  expect(await run(fake)).toEqual({ failure: "create", cleanupVerified: true });
  expect(fake.calls.filter((call) => call === "POST /servers")).toHaveLength(1);
  expect(fake.calls).not.toContain("POST /servers/42/actions/poweron");
  expect(fake.calls).toContain("DELETE /servers/42");
});

test("never boots or removes a foreign matching name", async () => {
  const fake = provider("foreign");
  expect(await run(fake)).toEqual({ failure: "create", cleanupVerified: false });
  expect(fake.calls).not.toContain("DELETE /servers/42");
  expect(fake.calls).not.toContain("POST /servers/42/actions/poweron");
});

test("does not report cleanup when one billable address survived", async () => {
  expect(await run(provider("ip-retained"))).toEqual({ failure: null, cleanupVerified: false });
});

test("over-budget pricing blocks all create requests", async () => {
  const fake = provider("over-budget");
  expect(await run(fake)).toEqual({ failure: "preflight", cleanupVerified: true });
  expect(fake.calls).toEqual(["GET /pricing"]);
});
