import { expect, test } from "bun:test";
import { createFakeTailscale, tailscaleComputer } from "./src";

const running = createFakeTailscale().status!;
const self = running.Self as Record<string, unknown>;

const answer = (status: unknown) => async () => ({
  code: 0,
  stdout: typeof status === "string" ? status : JSON.stringify(status),
  stderr: "",
});

test("a running Tailscale gives the lower case name and one address of this computer", async () => {
  expect(await tailscaleComputer(createFakeTailscale())).toEqual({
    ok: true,
    name: "agentbox.example.ts.net",
    address: "100.64.0.1",
  });
  const onlyV6 = { ...running, Self: { ...self, TailscaleIPs: ["fd7a:115c:a1e0::1"] } };
  expect(await tailscaleComputer({ run: answer(onlyV6) })).toMatchObject({
    address: "fd7a:115c:a1e0::1",
  });
});

test.each<[string, unknown, string]>([
  ["stopped", { ...running, BackendState: "Stopped" }, "is stopped"],
  ["signed out", { ...running, BackendState: "NeedsLogin" }, "is signed out"],
  ["not approved", { ...running, BackendState: "NeedsMachineAuth" }, "to approve this computer"],
  ["starting", { ...running, BackendState: "Starting" }, "not connected yet"],
  ["without a name", { ...running, Self: { ...self, DNSName: "" } }, "Turn on MagicDNS"],
  [
    "with MagicDNS off",
    { ...running, CurrentTailnet: { MagicDNSEnabled: false } },
    "Turn on MagicDNS",
  ],
  [
    "with a name elsewhere",
    { ...running, Self: { ...self, DNSName: "agentbox.example.com." } },
    "doesn't end in .ts.net",
  ],
  ["without an address", { ...running, Self: { ...self, TailscaleIPs: [] } }, "no IP address"],
  ["that answers no JSON", "agentbox someones-phone", "can't read"],
  ["that answers null", "null", "can't read"],
])("a Tailscale %s says what to do", async (_kind, status, message) => {
  const computer = await tailscaleComputer({ run: answer(status) });
  expect(computer).toMatchObject({ ok: false, message: expect.stringContaining(message) });
  expect(JSON.stringify(computer)).not.toMatch(/someones-phone|agentbox/);
});

test.each([
  [1, "not running"],
  [124, "did not answer in time"],
])("exit code %i stops at the first command found", async (code, message) => {
  const asked: string[] = [];
  const computer = await tailscaleComputer({
    async run(binary) {
      asked.push(binary);
      return { code, stdout: "agentbox", stderr: "agentbox" };
    },
  });
  expect(computer).toMatchObject({ ok: false, message: expect.stringContaining(message) });
  expect(JSON.stringify(computer)).not.toContain("agentbox");
  expect(asked).toEqual(["tailscale"]);
});

test("the usual folders and the macOS app are tried only while the command is missing", async () => {
  const asked: string[] = [];
  const found = (last: string) => ({
    async run(binary: string, args: readonly string[]) {
      const command = [binary, ...args].join(" ");
      asked.push(command);
      const code = command.includes(last) ? 0 : 127;
      return { code, stdout: JSON.stringify(running), stderr: "" };
    },
  });
  expect(await tailscaleComputer(found("Tailscale.app"))).toMatchObject({ ok: true });
  expect(asked).toEqual([
    "tailscale status --json",
    "/usr/bin/tailscale status --json",
    "/usr/local/bin/tailscale status --json",
    "/opt/homebrew/bin/tailscale status --json",
    "/usr/bin/env TAILSCALE_BE_CLI=1 /Applications/Tailscale.app/Contents/MacOS/Tailscale status --json",
  ]);
  asked.length = 0;
  expect(await tailscaleComputer(found("/usr/bin/tailscale"))).toMatchObject({ ok: true });
  expect(asked).toHaveLength(2);
  expect(await tailscaleComputer(found("nowhere"))).toMatchObject({
    ok: false,
    message: expect.stringContaining("can't find Tailscale"),
  });
});
