import { expect, test } from "bun:test";
import { createNetworkAddress, type NetworkAddressState } from "../src/network";
import { runNetworkCommand } from "../src/network/computer";
import type { NetworkComputer } from "../src/plugins";

const up = (address = "100.64.0.7", name = "Paws.example.ts.net"): NetworkComputer => ({
  ok: true,
  name,
  address,
});

function world(first: NetworkComputer | Error) {
  let answer = first;
  let refused: Error | null = null;
  let asked = 0;
  let ready = 0;
  const open: string[] = [];
  const address = createNetworkAddress({
    label: "Testnet",
    port: 8791,
    everyMs: 3_600_000,
    async computer() {
      asked += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async listen({ hostname, port }) {
      if (refused) throw refused;
      open.push(hostname);
      return {
        port,
        async stop() {
          open.splice(open.indexOf(hostname), 1);
        },
      };
    },
    async onReady() {
      ready += 1;
    },
  });
  return {
    address,
    open,
    counts: () => ({ asked, ready }),
    say(next: NetworkComputer | Error) {
      answer = next;
    },
    refuse(error: Error | null) {
      refused = error;
    },
  };
}

const message = (state: NetworkAddressState) => {
  expect(state).toMatchObject({ ready: false, url: null });
  return state.message;
};

test("Paws opens the address once the network is up and follows a changed one", async () => {
  const { address, open, say, counts } = world({ ok: false, message: "Testnet is stopped." });
  expect(message(await address.refresh())).toBe("Testnet is stopped.");
  expect(open).toEqual([]);
  say(up());
  const shared = await Promise.all([address.refresh(), address.refresh()]);
  expect(shared[0]).toEqual({
    ready: true,
    url: "http://paws.example.ts.net:8791",
    message: null,
  });
  expect(counts()).toEqual({ asked: 2, ready: 1 });
  expect(open).toEqual(["100.64.0.7"]);
  say(up("100.64.0.7", "renamed.example.ts.net"));
  expect((await address.refresh()).url).toBe("http://renamed.example.ts.net:8791");
  expect(open).toEqual(["100.64.0.7"]);
  say(up("fd7a::9"));
  expect((await address.refresh()).ready).toBe(true);
  expect(open).toEqual(["fd7a::9"]);
  say({ ok: false, message: "Testnet is stopped." });
  expect(message(await address.refresh())).toBe("Testnet is stopped.");
  await address.stop();
  expect(open).toEqual([]);
});

test("a wildcard address, a bad name and a plugin that throws open nothing", async () => {
  const { address, open, say } = world(up("0.0.0.0"));
  const wildcards = ["0.0.0.0", "::", "::0", "::ffff:0.0.0.0", "paws.internal"];
  for (const bad of wildcards) {
    say(up(bad));
    expect(message(await address.refresh())).toContain("no usable name and address");
  }
  for (const name of ["100.64.0.7", "", "two words", "paws/x"]) {
    say(up("100.64.0.7", name));
    expect(message(await address.refresh())).toContain("no usable name and address");
  }
  say(new Error("private detail"));
  expect(message(await address.refresh())).toBe("Testnet could not tell this computer's address.");
  expect(open).toEqual([]);
  await address.stop();
});

test("an address Paws can't listen on names the settings that help", async () => {
  const { address, refuse } = world(up());
  refuse(Object.assign(new Error("taken"), { code: "EADDRINUSE" }));
  expect(message(await address.refresh())).toContain("Set PAWS_RUNNER_NETWORK_PORT");
  refuse(Object.assign(new Error("absent"), { code: "EADDRNOTAVAIL" }));
  expect(message(await address.refresh())).toContain("PAWS_RUNNER_ENROLLMENT_URL");
  refuse(null);
  expect((await address.refresh()).ready).toBe(true);
  await address.stop();
});

test("a network's command answers with an exit code and gets no secrets from Paws", async () => {
  expect((await runNetworkCommand("/no/such/program", [])).code).toBe(127);
  expect((await runNetworkCommand("/bin/sh", ["-c", "exit 3"])).code).toBe(3);
  process.env.PAWS_TEST_SECRET = "synthetic";
  try {
    const { code, stdout } = await runNetworkCommand("/usr/bin/env", []);
    expect(code).toBe(0);
    expect(stdout).toContain("PATH=");
    expect(stdout).not.toContain("PAWS_TEST_SECRET");
  } finally {
    delete process.env.PAWS_TEST_SECRET;
  }
});
