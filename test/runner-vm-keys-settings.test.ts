import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { readTailscaleAuthKey, readVmProviderToken } from "../src/config";
import { storedSecrets, useDatabaseSecrets } from "../src/credentials";
import { putVmProviderCheckSteps, vmProviderCheckSteps, type Db } from "../src/db";
import { handleRunnerVmKeysSettingsRequest } from "../src/settings";
import { tempHome } from "./helpers";
import { describePglite } from "./pglite-fixtures";

const url = "http://127.0.0.1:8787/api/settings/runner-vm-keys";
const homes: string[] = [];
const none = { exeDev: false, boat: false };
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function instance(store?: Db) {
  const home = tempHome();
  homes.push(home);
  const audits: string[] = [];
  const call = async (request: Request, role = "admin") =>
    (await handleRunnerVmKeysSettingsRequest(request, {
      home,
      csrfToken: "csrf",
      role,
      ...(store === undefined ? {} : { store }),
      audit: async (action, subject) => {
        audits.push(`${action}: ${subject}`);
      },
    }))!;
  return { home, audits, call };
}

const headers = { "content-type": "application/json", "x-paws-csrf": "csrf" };
const put = (body: unknown) =>
  new Request(url, { method: "PUT", headers, body: JSON.stringify(body) });
const clear = (key: string) => new Request(`${url}?key=${key}`, { method: "DELETE", headers });

test("PUT then GET shows both keys set, and the readers see the saved values", async () => {
  const { home, audits, call } = instance();
  expect(await (await call(new Request(url))).json()).toEqual(none);
  const saved = await call(put({ exeDev: " exe-token-1 ", boat: "boat-key-123456" }));
  expect(saved.status).toBe(200);
  const text = await saved.text();
  expect(text).not.toContain("exe-token-1");
  expect(text).not.toContain("boat-key-123456");
  expect(await (await call(new Request(url))).json()).toEqual({
    ...none,
    exeDev: true,
    boat: true,
  });
  expect(readVmProviderToken(home, "exe-dev")).toBe("exe-token-1");
  expect(readVmProviderToken(home, "boat")).toBe("boat-key-123456");
  expect(audits).toEqual([
    "settings.runner_vm_keys: Saved the exe.dev API token",
    "settings.runner_vm_keys: Saved the Boat API token",
  ]);
});

test("DELETE clears one key and leaves the other", async () => {
  const { home, call } = instance();
  await call(put({ exeDev: "exe-token-1", boat: "boat-key-123456" }));
  const cleared = await call(clear("boat"));
  expect(await cleared.json()).toEqual({ ...none, exeDev: true });
  expect(readVmProviderToken(home, "boat")).toBeNull();
  expect(readVmProviderToken(home, "exe-dev")).toBe("exe-token-1");
  expect((await call(clear("other"))).status).toBe(400);
});

test("members, a missing CSRF token and a spaced key are refused", async () => {
  const { home, call } = instance();
  expect((await call(new Request(url), "member")).status).toBe(403);
  expect((await call(put({ exeDev: "exe-token-1" }), "member")).status).toBe(403);
  expect((await call(clear("exeDev"), "member")).status).toBe(403);
  const noCsrf = new Request(url, { method: "PUT", body: JSON.stringify({ exeDev: "a" }) });
  expect((await call(noCsrf)).status).toBe(403);
  expect((await call(put({ exeDev: "two words" }))).status).toBe(400);
  expect(readVmProviderToken(home, "exe-dev")).toBeNull();
});

test("VM key settings never create a legacy network key", async () => {
  const { home, call } = instance();
  expect((await call(put({ tailscale: "tskey-auth-synthetic" }))).status).toBe(400);
  expect((await call(clear("tailscale"))).status).toBe(400);
  expect(readTailscaleAuthKey(home)).toBeNull();
});

describePglite((connect) => {
  test("the boat key saves to and clears from the secret table", async () => {
    const before = process.env.PAWS_SECRET_KEY;
    process.env.PAWS_SECRET_KEY = randomBytes(32).toString("base64");
    const handle = await connect();
    const { home, audits, call } = instance();
    const secrets = await useDatabaseSecrets(handle.db, join(home, "secrets"));
    try {
      const saved = await call(put({ boat: "boat-key-123456" }));
      const text = await saved.text();
      expect(JSON.parse(text)).toEqual({ ...none, boat: true });
      expect(text).not.toMatch(/boat-key|insta-key/);
      expect(audits.join("\n")).not.toMatch(/boat-key|insta-key/);
      const names = () => storedSecrets()?.map((row) => row.name) ?? [];
      expect(names()).toEqual(expect.arrayContaining(["boat-token"]));
      expect(readVmProviderToken(home, "boat")).toBe("boat-key-123456");
      expect(await (await call(clear("boat"))).json()).toEqual(none);
      expect(names()).not.toContain("boat-token");
      expect(readVmProviderToken(home, "boat")).toBeNull();
    } finally {
      await secrets.close();
      await handle.close();
      if (before === undefined) delete process.env.PAWS_SECRET_KEY;
      else process.env.PAWS_SECRET_KEY = before;
    }
  });

  test("clearing the Boat key forgets its last check", async () => {
    const handle = await connect();
    try {
      const { call } = instance(handle.db);
      const joined = {
        name: "boat" as const,
        state: "rejected" as const,
        message: "Boat refused the key.",
        facts: [],
        checkedAt: 1_000,
        lastWorkingAt: null,
      };
      const row = () => handle.db.run((q) => vmProviderCheckSteps(q, "boat"));
      await handle.db.run((q) => putVmProviderCheckSteps(q, joined));
      await call(clear("boat"));
      expect(await row()).toBeNull();
    } finally {
      await handle.close();
    }
  });
});
