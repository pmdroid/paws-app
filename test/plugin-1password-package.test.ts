import { expect, test } from "bun:test";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchDirectory } from "./local/scratch";
import { packagedPlugin } from "./packaged-plugin";

const token = `ops_${Buffer.from(
  JSON.stringify({
    signInAddress: "paws.example",
    userAuth: {
      method: "SRPg-4096",
      alg: "PBES2g-HS256",
      iterations: 100000,
      salt: "A".repeat(22),
    },
    email: "service@paws.example",
    srpX: "ab".repeat(32),
    muk: {
      ...{ alg: "A256GCM", ext: true, k: "A".repeat(43), kty: "oct", kid: "mp" },
      key_ops: ["encrypt", "decrypt"],
    },
    secretKey: "A3-AAAAAA-AAAAAA-AAAAA-AAAAA-AAAAA-AAAAA",
    throttleSecret: { seed: "ab".repeat(32), uuid: "A".repeat(26) },
    deviceUuid: "a".repeat(26),
  }),
).toString("base64url")}`;

/* Why: Runs as an installed plugin does: one file, with no node_modules folder to read the SDK's WebAssembly from. */
const HOST = `
const sent = [];
globalThis.fetch = async (input) => {
  sent.push(new URL(input.url ?? input).pathname);
  throw new Error("offline");
};
let loaded = 0;
WebAssembly.Module = new Proxy(WebAssembly.Module, {
  construct: (module, args) => (loaded++, new module(...args)),
});
const provider = (await import("./plugin.js")).default();
const read = (repository) =>
  provider.resolve(
    {
      settings: async () => ({ vaults: [{ name: "ci", repositories: ["acme/web"] }] }),
      secret: async () => process.env.FAKE_TOKEN,
      signal: new AbortController().signal,
      now: Date.now,
    },
    { repository, itemId: "item", runId: "run", refs: [{ name: "URL", ref: "op://ci/db/url" }] },
  );
const denied = await read("acme/other");
const before = loaded;
const result = await read("acme/web");
console.log(JSON.stringify({ denied, before, result, loaded, sent }));
`;

test("the packaged 1Password plugin carries the SDK and loads it only for a read", async () => {
  await packagedPlugin("1password");
  const dist = join(import.meta.dir, "../packages/plugin-1password/dist");
  expect(readFileSync(join(dist, "THIRD-PARTY-LICENSES.txt"), "utf8")).toContain(
    "@1password/sdk-core",
  );
  const folder = scratchDirectory("paws-1password-");
  try {
    copyFileSync(join(dist, "plugin.js"), join(folder, "plugin.js"));
    writeFileSync(join(folder, "host.js"), HOST);
    const host = Bun.spawn([process.execPath, "--no-env-file", "host.js"], {
      cwd: folder,
      env: { FAKE_TOKEN: token },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(host.stdout).text(),
      new Response(host.stderr).text(),
      host.exited,
    ]);
    expect(stderr).toBe("");
    expect(stdout).not.toContain(token);
    expect(JSON.parse(stdout)).toEqual({
      denied: { values: {}, missing: [{ name: "URL", reason: "not_allowed" }] },
      before: 0,
      result: { values: {}, missing: [{ name: "URL", reason: "unavailable" }] },
      loaded: 1,
      sent: ["/api/v3/auth/start"],
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
