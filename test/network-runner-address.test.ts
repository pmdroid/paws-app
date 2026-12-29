import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { startPaws } from "../src/index";
import { networkFor } from "../src/network";
import type { NetworkComputer, NetworkComputerHost } from "../src/plugins";
import { openRunnerDaemon } from "../src/runner-daemon";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { storePlugin } from "./packaged-plugin";
import { waitFor } from "./wait-for";

const PLUGIN = `export default () => ({
  definition: { kind: "network", name: "testnet", apiVersion: 1, implementationVersion: "1.0.0", needs: [] },
  async computer({ run }) {
    return JSON.parse((await run("testnet", ["status"])).stdout);
  },
});`;

async function installTestnet(home: string) {
  const code = new TextEncoder().encode(PLUGIN);
  const manifest = {
    ...{ format: 1, package: "@acme/paws-plugin-testnet", version: "1.0.0", id: "testnet" },
    ...{ kind: "network", label: "Testnet", apiVersion: 1, needs: [], entry: "plugin.js" },
    sha256: new Bun.CryptoHasher("sha256").update(code).digest("hex"),
  };
  await withHomeStore(home, (db) => storePlugin(db, manifest, code));
}

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

const answers = (computer: () => NetworkComputer): NetworkComputerHost["run"] => {
  return async (binary, args) => {
    expect([binary, ...args]).toEqual(["testnet", "status"]);
    return { code: 0, stdout: JSON.stringify(computer()), stderr: "" };
  };
};

const answersAt = (url: string) =>
  fetch(url).then(
    (response) => response.status,
    () => null,
  );

test("a network that comes up later serves runners, and only them, without a restart", async () => {
  const home = await migratedHome();
  await installTestnet(home);
  const port = freePort();
  let computer: NetworkComputer = { ok: false, message: "Testnet is stopped." };
  const paws = await startPaws(
    { ...localEnv(home), PAWS_EXECUTION: "remote", PAWS_RUNNER_NETWORK_PORT: String(port) },
    { networkAddress: { run: answers(() => computer), everyMs: 10 } },
  );
  try {
    await paws.ready;
    const { request } = await openLocalPaws(paws.server);
    expect(networkFor(paws.store)?.settings.network).toBe("testnet");
    const origin = `http://127.0.0.1:${port}`;
    expect(await answersAt(`${origin}/health`)).toBeNull();
    computer = { ok: true, name: "localhost", address: "127.0.0.1" };
    await waitFor(() => answersAt(`${origin}/health`), { what: "the network's address" });
    for (const path of ["/", "/api/me", "/api/runners", "/issues"])
      expect([path, await answersAt(origin + path)]).toEqual([path, 404]);
    const webhook = await fetch(`${origin}/webhooks/linear`, { method: "POST", body: "{}" });
    expect(webhook.status).toBe(404);
    const offered = await request("/api/runners/enrollments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Elsewhere", kind: "vm_host" }),
    });
    expect(offered.status).toBe(200);
    const { token, config } = (await offered.json()) as { token: string; config: unknown };
    expect(config).toBeNull();
    const runner = openRunnerDaemon({
      root: join(home, "test-runner"),
      controlPlaneUrl: `http://localhost:${port}`,
      allowedRepositories: [],
    });
    try {
      expect((await runner.enroll("Elsewhere", token)).phase).toBe("paired");
      await runner.heartbeat();
    } finally {
      runner.close();
    }
    expect(await (await request("/api/runners")).text()).toContain("Elsewhere");
  } finally {
    await paws.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a taken port leaves Paws running", async () => {
  const home = await migratedHome();
  await installTestnet(home);
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") });
  let asked = 0;
  const run = answers(() => {
    asked += 1;
    return { ok: true, name: "localhost", address: "127.0.0.1" };
  });
  const paws = await startPaws(
    { ...localEnv(home), PAWS_RUNNER_NETWORK_PORT: String(taken.port) },
    { networkAddress: { run, everyMs: 10 } },
  );
  try {
    await paws.ready;
    await waitFor(() => asked > 1, { what: "a second try" });
    expect(await answersAt(`http://127.0.0.1:${paws.server.port}/health`)).toBe(200);
    expect(await (await fetch(`http://127.0.0.1:${taken.port}/`)).text()).toBe("other");
  } finally {
    await paws.stop();
    taken.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("without a network that gives an address, remote work is refused", async () => {
  const home = await migratedHome();
  try {
    await expect(startPaws({ ...localEnv(home), PAWS_EXECUTION: "remote" })).rejects.toThrow(
      "Remote execution requires a runner address",
    );
    await expect(startPaws({ ...localEnv(home), PAWS_RUNNER_NETWORK_PORT: "0" })).rejects.toThrow(
      "PAWS_RUNNER_NETWORK_PORT must be an integer from 1 to 65535.",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
