import { afterEach, expect, test } from "bun:test";
import { rmSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { eq } from "drizzle-orm";
import { useSettingsStore, vmProviderTokenPath } from "../src/config";
import { writeSecretFile } from "../src/credentials";
import { putWorkspaceUser, syncWorkspaceMember } from "../src/db";
import {
  boatVmDefinition,
  exeDevVmDefinition,
  hetznerVmDefinition,
  hetznerVmTokenDefinition,
  type SetupVmPlugin,
} from "../src/plugins";
import { definePlugin } from "../src/plugins/api";
import { handlePluginSettings, type PluginAdministration } from "../src/settings";
import { fakeVmProvider } from "./fake-vm-provider";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { workspaceWithRunners } from "./runner-slot-fixture";
import { sectionSettings } from "./saved-settings";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Entry = {
  id: string;
  revision: number;
  workspace: Record<string, unknown>;
  secrets?: { id: string }[];
  canEdit: boolean;
  problem?: string;
};
type Body = {
  values: Record<string, unknown>;
  secrets?: Record<string, string>;
  expectedRevision?: number;
};

type VmPluginSetup = SetupVmPlugin["setup"];

const origin = "http://127.0.0.1:8787";
const setupBase = {
  firstKeyOnly: false,
  ready: true,
  size: null,
  note: () => "",
  values: async () => ({}),
  save: async () => null,
} satisfies VmPluginSetup;

/* Why: The settings route with the plugin system off, as most installations run it. */
async function forms(vms: NonNullable<PluginAdministration["vms"]>) {
  const { db, close } = await tempStore();
  const home = tempHome();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const { workspace } = await workspaceWithRunners(db);
  for (const [id, role] of [
    ["u1", "admin"],
    ["u2", "member"],
  ] as const) {
    await putWorkspaceUser(db, {
      id,
      linearUserId: "linear-" + id,
      name: id,
      email: id + "@example.test",
    });
    await syncWorkspaceMember(db, {
      workspaceId: workspace.id,
      userId: id,
      role,
      active: true,
      teamIds: [],
      now: 1,
    });
  }
  const send = (method: string, body?: unknown, userId = "u1", from = origin) =>
    handlePluginSettings(
      new Request(origin + "/api/settings/plugins", {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf", origin: from },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      {
        home,
        store: db,
        csrfToken: "csrf",
        trustedOrigin: origin,
        principal: {
          workspaceId: workspace.id,
          userId,
          role: userId === "u2" ? "member" : "admin",
          authenticatedAt: 0,
          teamIds: [],
        },
        plugins: {
          loaded: false,
          installations: [],
          vms,
          forWorkspace: () => ({
            current: async () => ({}),
            update: async () => {
              throw new Error("a VM provider saves through its form");
            },
          }),
        },
      },
    );
  const entries = async (userId?: string) => {
    const response = await send("GET", undefined, userId);
    expect(response.status).toBe(200);
    return ((await response.json()) as { entries: Entry[] }).entries;
  };
  const entry = async (name: string, userId?: string) =>
    (await entries(userId)).find(({ id }) => id === "vm-provider:" + name)!;
  const save = async (name: string, body: Body, userId?: string, from?: string) =>
    send(
      "PUT",
      {
        id: "vm-provider:" + name,
        expectedRevision: (await entry(name))?.revision ?? 0,
        ...body,
      },
      userId,
      from,
    );
  return { db, home, workspaceId: workspace.id, send, entries, entry, save };
}

test("VM provider settings check declared fields, name the wrong one and refuse a stale form", async () => {
  const { db, workspaceId, send, entry, save } = await forms([
    { definition: exeDevVmDefinition },
    { definition: boatVmDefinition },
  ]);
  const refused = async (response: Response) => {
    expect(response.status).toBe(400);
    return ((await response.json()) as { error: string }).error;
  };
  expect((await save("boat", { values: { snapshot: "bsh_1" } }, "u2")).status).toBe(403);
  expect(
    (await save("boat", { values: { snapshot: "bsh_1" } }, "u1", "https://untrusted.test")).status,
  ).toBe(403);
  expect(await refused(await save("boat", { values: { snapshot: "bad snapshot" } }))).toContain(
    'Check "',
  );
  expect(await refused(await save("exe-dev", { values: { exeDevImage: "true" } }))).toContain(
    'Check "',
  );
  expect(await refused(await save("boat", { values: { size: "big" } }))).toContain(
    "no such setting",
  );
  // Why: The key is saved with the other VM keys, never through the settings of a provider that Paws stores.
  await refused(await save("boat", { values: {}, secrets: { token: "private-marker" } }));
  await refused(
    await send("POST", {
      id: "vm-provider:boat",
      slot: "token",
      version: 0,
      secret: "private-marker",
    }),
  );
  expect((await save("removed", { values: {} })).status).toBe(404);
  expect((await entry("boat")).workspace).toEqual({});

  expect(await (await save("boat", { values: { snapshot: "bsh_1" } })).json()).toEqual({
    saved: true,
    revision: 1,
  });
  expect((await save("boat", { values: { snapshot: "bsh_2" }, expectedRevision: 0 })).status).toBe(
    409,
  );
  expect((await save("exe-dev", { values: { exeDevImage: true } })).status).toBe(200);
  expect(await entry("boat", "u2")).toMatchObject({
    canEdit: false,
    workspace: { snapshot: "bsh_1" },
  });
  const audited = await db.run((q) =>
    q.all(
      q.orm
        .select({
          workspaceId: q.t.workspaceAccessAudit.workspaceId,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit),
    ),
  );
  expect(audited).toContainEqual({
    workspaceId,
    subject: "Updated settings of vm-provider:boat",
  });
  expect(JSON.stringify(audited)).not.toContain("bsh_1");
  // Why: The role in the session can be older than the one in the workspace.
  await db.transaction(function* (q) {
    const member = q.t.workspaceMember;
    yield* q.exec(q.orm.update(member).set({ role: "member" }).where(eq(member.userId, "u1")));
  });
  expect((await save("boat", { values: { snapshot: "bsh_3" } })).status).toBe(403);
});

test("a VM form refuses a value outside the plugin's choices, also when the plugin has a default", async () => {
  const definition = definePlugin({
    ...fakeVmProvider().plugin.definition,
    vm: { label: "Fake" },
    settings: {
      schemaVersion: 1,
      schema: {
        type: "object",
        properties: { zone: { type: "string", enum: ["north", "south"] } },
      },
      defaults: { zone: "north" },
      scope: "workspace",
      secrets: [{ id: "token", credentialKind: "api-token", label: "Key" }],
    },
  });
  const { entry, save } = await forms([{ definition }]);
  expect((await save("fake", { values: { zone: "west" } })).status).toBe(400);
  expect((await entry("fake")).workspace).toEqual({});
  expect((await save("fake", { values: { zone: "south" } })).status).toBe(200);
  expect(await entry("fake")).toMatchObject({
    workspace: { zone: "south" },
    effective: { zone: "south" },
    sources: { zone: "workspace" },
  });
});

test("saved values an updated VM provider no longer takes are named on its page", async () => {
  const definition = (region: object, required: string[]) =>
    definePlugin({
      kind: "vm-provider",
      name: "harbor",
      apiVersion: 1,
      implementationVersion: "1",
      needs: [],
      settings: {
        schemaVersion: 1,
        scope: "workspace",
        schema: { type: "object", properties: { region: { type: "string", ...region } }, required },
      },
      vm: { label: "Harbor" },
    });
  const vms = [{ definition: definition({}, []) }];
  const { entry, save } = await forms(vms);
  expect((await save("harbor", { values: { region: "eu west" } })).status).toBe(200);
  expect((await entry("harbor")).problem).toBeUndefined();
  vms[0] = { definition: definition({ pattern: "^[a-z]+$" }, ["region"]) };
  expect(await entry("harbor")).toMatchObject({
    workspace: { region: "eu west" },
    problem: expect.stringContaining("no longer fit this version of the plugin"),
  });
  expect((await save("harbor", { values: { region: "eu" } })).status).toBe(200);
  expect((await entry("harbor")).problem).toBeUndefined();
});

test("a plugin that keeps its own settings gets its key and settings together and refuses a stale form", async () => {
  let stored: Record<string, string | boolean | null> = {
    location: "fsn1",
    serverType: "cpx31",
    serverHourlyUsd: "0.04",
    ipv4HourlyUsd: "0.002",
    firewallId: "",
    placement: false,
    installationId: "paws-1",
  };
  const saves: unknown[] = [];
  const setup: VmPluginSetup = {
    ...setupBase,
    values: async () => ({ ...stored }),
    async save(values, shown) {
      if (values.serverType === "cpx99") return "Hetzner has no server type cpx99.";
      saves.push({ values, shown });
      const { token, ...rest } = values;
      stored = {
        ...rest,
        installationId: token ? `paws-${saves.length + 1}` : stored.installationId!,
      };
      return null;
    },
  };
  const { send, entry, save } = await forms([{ definition: hetznerVmDefinition, setup }]);
  const before = await entry("hetzner");
  expect(before).toMatchObject({
    canEdit: true,
    secrets: [{ id: "token" }],
    workspace: { location: "fsn1", placement: false },
  });
  const form = { ...before.workspace };
  expect(JSON.stringify(before)).not.toContain("paws-1");
  const wrong = await save("hetzner", { values: { ...form, serverHourlyUsd: "four cents" } });
  expect(await wrong.json()).toEqual({
    error: 'Check "Server price per hour in USD" and try again.',
  });
  const { serverType: _, ...missing } = form;
  expect(await (await save("hetzner", { values: missing })).json()).toEqual({
    error: 'Enter "Server type" and try again.',
  });
  expect((await save("hetzner", { values: form, secrets: { token: "two words" } })).status).toBe(
    400,
  );
  expect((await save("hetzner", { values: form, secrets: { other: "key" } })).status).toBe(400);
  const refused = await save("hetzner", { values: { ...form, serverType: "cpx99" } });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ error: "Hetzner has no server type cpx99." });
  expect(saves).toEqual([]);

  const saved = await save("hetzner", {
    values: { ...form, placement: true },
    secrets: { token: " private-marker " },
  });
  expect(saved.status).toBe(200);
  expect(saves).toEqual([
    {
      values: { ...form, firewallId: "", placement: true, token: "private-marker" },
      shown: { ...form, firewallId: "", installationId: "paws-1" },
    },
  ]);
  const stale = await save("hetzner", { values: form, expectedRevision: before.revision });
  expect(stale.status).toBe(409);
  expect((await save("hetzner", { values: { ...form, location: "nbg1" } })).status).toBe(200);
  expect(saves[1]).toMatchObject({ values: { location: "nbg1", placement: false } });
  expect(JSON.stringify(saves[1])).not.toContain("private-marker");
  expect(await (await send("GET")).text()).not.toContain("private-marker");

  // Why: The settings look the same after a new token, so only the revision shows that the open form is old.
  const { revision, workspace: same } = await entry("hetzner");
  expect(
    (await save("hetzner", { values: same, secrets: { token: "second-marker" } })).status,
  ).toBe(200);
  expect((await entry("hetzner")).workspace).toEqual(same);
  const late = { values: same, secrets: { token: "third-marker" }, expectedRevision: revision };
  expect((await save("hetzner", late)).status).toBe(409);
});

test("one provider whose settings can't be read leaves the other forms open", async () => {
  const { entry, save } = await forms([
    {
      definition: hetznerVmDefinition,
      setup: {
        ...setupBase,
        values: async () => {
          throw new Error("no such table");
        },
      },
    },
    { definition: exeDevVmDefinition },
  ]);
  expect(await entry("hetzner")).toMatchObject({
    canEdit: false,
    workspace: {},
    problem: "Paws can’t read the saved settings of this plugin. Reload and try again.",
  });
  expect(await entry("exe-dev")).toMatchObject({ canEdit: true });
  expect((await entry("exe-dev")).problem).toBeUndefined();
  expect((await save("exe-dev", { values: (await entry("exe-dev")).workspace })).status).toBe(200);
});

test("an operator profile takes only the first key", async () => {
  const saves: unknown[] = [];
  const setup: VmPluginSetup = {
    ...setupBase,
    firstKeyOnly: true,
    async save(values) {
      saves.push(values);
      return null;
    },
  };
  const { home, entry, save } = await forms([{ definition: hetznerVmTokenDefinition, setup }]);
  expect((await save("hetzner", { values: {}, secrets: { token: "first" } })).status).toBe(200);
  expect(saves).toEqual([{ token: "first" }]);
  mkdirSync(dirname(vmProviderTokenPath(home, "hetzner")), { recursive: true });
  writeSecretFile(vmProviderTokenPath(home, "hetzner"), "first");
  expect(await entry("hetzner")).toMatchObject({ canEdit: false });
  const second = await save("hetzner", { values: {}, secrets: { token: "second" } });
  expect(second.status).toBe(400);
  expect(await second.json()).toEqual({
    error: "The operator of this Paws manages these settings.",
  });
  expect(saves).toHaveLength(1);
});

test("a plugin built for an older Paws keeps its form, and its password never becomes a setting", async () => {
  const saves: unknown[] = [];
  const { settings: _, ...older } = hetznerVmDefinition;
  const setup: VmPluginSetup = {
    ...setupBase,
    description: {
      scope: "installation",
      restartRequired: true,
      fields: [
        { id: "apiToken", type: "password", label: "Token" },
        // Why: Patterns of older plugins were read without the "u" flag, where this escape is allowed.
        {
          id: "location",
          type: "text",
          label: "Location",
          required: true,
          pattern: "^[a-z\\_0-9]+$",
        },
      ],
    },
    values: async () => ({ location: "fsn1", apiToken: null }),
    async save(values) {
      saves.push(values);
      return null;
    },
  };
  const { entry, save } = await forms([{ definition: older, setup }]);
  const shown = await entry("hetzner");
  expect(shown).toMatchObject({
    scope: "installation",
    restartRequired: true,
    schema: { properties: { location: { type: "string" } } },
    secrets: [{ id: "apiToken", label: "Token" }],
    workspace: { location: "fsn1" },
  });
  expect(JSON.stringify((shown as unknown as { schema: unknown }).schema)).not.toContain(
    "apiToken",
  );
  const next = { values: { location: " nbg1 " }, secrets: { apiToken: "private-marker" } };
  expect((await save("hetzner", next)).status).toBe(200);
  expect(saves).toEqual([{ location: "nbg1", apiToken: "private-marker" }]);
});
