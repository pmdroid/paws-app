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
const none = { exeDev: false, tailscale: false, boat: false };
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
  const saved = await call(put({ exeDev: " exe-token-1 ", tailscale: "tskey-auth-1" }));
  expect(saved.status).toBe(200);
  const text = await saved.text();
  expect(text).not.toContain("exe-token-1");
  expect(text).not.toContain("tskey-auth-1");
  expect(await (await call(new Request(url))).json()).toEqual({
    ...none,
    exeDev: true,
    tailscale: true,
  });
  expect(readVmProviderToken(home, "exe-dev")).toBe("exe-token-1");
  expect(readTailscaleAuthKey(home)).toBe("tskey-auth-1");
  expect(audits).toEqual([
    "settings.runner_vm_keys: Saved the exe.dev API token",
    "settings.runner_vm_keys: Saved the Tailscale key",
  ]);
});

test("DELETE clears one key and leaves the other", async () => {
  const { home, call } = instance();
  await call(put({ exeDev: "exe-token-1", tailscale: "tskey-auth-1" }));
  const cleared = await call(clear("tailscale"));
  expect(await cleared.json()).toEqual({ ...none, exeDev: true });
  expect(readTailscaleAuthKey(home)).toBeNull();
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
  expect((await call(put({ tailscale: "two words" }))).status).toBe(400);
  expect(readVmProviderToken(home, "exe-dev")).toBeNull();
});

test("the Tailscale slot takes an OAuth client secret or an auth key, nothing else", async () => {
  const { home, call } = instance();
  const wrong = await call(put({ tailscale: "not-a-tailscale-key" }));
  expect(wrong.status).toBe(400);
  expect(((await wrong.json()) as { error: string }).error).toContain("tskey-client-");
  expect(readTailscaleAuthKey(home)).toBeNull();
  expect((await call(put({ tailscale: "tskey-client-kAbC1CNTRL-s3cr3t" }))).status).toBe(200);
  expect(readTailscaleAuthKey(home)).toBe("tskey-client-kAbC1CNTRL-s3cr3t");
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

  test("saving or clearing the Tailscale key forgets its last join", async () => {
    const handle = await connect();
    try {
      const { call } = instance(handle.db);
      const joined = {
        name: "tailscale" as const,
        state: "rejected" as const,
        message: "Tailscale refused the key: it is expired or revoked.",
        facts: [],
        checkedAt: 1_000,
        lastWorkingAt: null,
      };
      const row = () => handle.db.run((q) => vmProviderCheckSteps(q, "tailscale"));
      await handle.db.run((q) => putVmProviderCheckSteps(q, joined));
      await call(put({ tailscale: "tskey-auth-new" }));
      expect(await row()).toBeNull();
      await handle.db.run((q) => putVmProviderCheckSteps(q, joined));
      await call(clear("tailscale"));
      expect(await row()).toBeNull();
    } finally {
      await handle.close();
    }
  });
});
