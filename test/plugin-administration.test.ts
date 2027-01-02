import { expect, test } from "bun:test";
import { definePlugin } from "../src/plugins";
import { pluginHealth } from "../src/settings/plugin-list";
import { pluginFixture } from "./plugin-admin-fixture";

const id = "vm-provider:fake";
test("installed provider settings validate on save and never echo repository values or bindings", async () => {
  const site = await pluginFixture();
  const request = (
    method: string,
    body?: unknown,
    member = false,
    csrf = member ? site.csrfToken : site.adminCsrfToken,
  ) =>
    fetch(site.origin + "/api/settings/plugins", {
      method,
      headers: {
        cookie: member ? site.cookie : site.adminCookie,
        origin: site.origin,
        "x-paws-csrf": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  try {
    // Security: A plugin without a personal setting has nothing for a member.
    expect(await (await request("GET", undefined, true)).json()).toEqual({ entries: [] });
    expect(await (await request("GET")).json()).toMatchObject({
      entries: [
        { id, revision: 0, defaults: { allow: true, count: 2 }, repositoryKeys: ["count"] },
      ],
    });
    const save = { id, expectedRevision: 0, values: { allow: false, count: 3 } };
    expect((await request("PUT", save, true)).status).toBe(403);
    expect((await request("PUT", save, false, "wrong")).status).toBe(403);
    for (const wrong of [
      { id: "unknown" },
      { values: { count: -1 } },
      { values: { access: "plain" } },
      { values: undefined },
    ])
      expect((await request("PUT", { ...save, ...wrong })).status).toBe(400);
    const accepted = await request("PUT", save);
    expect(await accepted.json()).toEqual({ saved: true, revision: 1 });
    expect((await request("PUT", save)).status).toBe(409);
    const { entries } = (await (await request("GET")).json()) as { entries: object[] };
    const shown = entries[0];
    expect(shown).toMatchObject({ revision: 1, workspace: { allow: false, count: 3 } });
    for (const gone of ["effective", "sources", "mainCommit"])
      expect(shown).not.toHaveProperty(gone);
    const binding = { id, slot: "access", version: 0, secret: "private-marker" };
    expect((await request("POST", binding)).status).toBe(200);
    expect((await request("POST", binding)).status).toBe(409);
    expect(
      (await request("POST", { ...binding, version: 1, secret: "new-private-marker" })).status,
    ).toBe(200);
    const check = await (await request("POST", { id })).json();
    expect(check).toMatchObject({
      state: "working",
      facts: [
        { name: "key", text: "working" },
        { name: "echo", text: "[redacted]" },
      ],
    });
    expect(await (await request("GET")).text()).not.toContain("private-marker");
    expect((await request("DELETE", { id, slot: "access", version: 2 })).status).toBe(200);
    expect(await (await request("GET")).json()).toMatchObject({
      entries: [{ bindings: [{ id: "token" }, { id: "access", version: 0 }] }],
    });
    expect(site.driver.vms.size).toBe(0);
  } finally {
    await site.close();
  }
}, 30000);

test("one plugin's settings that no longer fit leave every page open and can be repaired", async () => {
  const site = await pluginFixture();
  const agent = "agent-provider:sample";
  const sample = (properties: object, required: string[]) => ({
    definition: definePlugin({
      kind: "agent-provider",
      name: "sample",
      apiVersion: 1,
      implementationVersion: "1",
      needs: [],
      settings: {
        schemaVersion: 1,
        scope: "workspace",
        schema: { type: "object", additionalProperties: false, properties, required },
      },
    } as Parameters<typeof definePlugin>[0]),
  });
  const request = (body?: unknown) =>
    fetch(site.origin + "/api/settings/plugins", {
      method: body ? "PUT" : "GET",
      headers: {
        cookie: site.adminCookie,
        origin: site.origin,
        "x-paws-csrf": site.adminCsrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const entry = async (wanted: string) => {
    const response = await request();
    expect(response.status).toBe(200);
    const { entries } = (await response.json()) as { entries: { id: string }[] };
    return entries.find((item) => item.id === wanted);
  };
  const save = (expectedRevision: number, values: object) =>
    request({ id: agent, expectedRevision, values });
  try {
    site.installations.push(sample({ mode: { type: "string" }, old: { type: "string" } }, []));
    expect((await save(0, { mode: "fast", old: "x" })).status).toBe(200);
    site.installations.pop();
    site.installations.push(sample({ mode: { type: "string", enum: ["slow"] } }, ["mode"]));
    expect(await entry(agent)).toMatchObject({
      revision: 1,
      canEdit: true,
      workspace: { mode: "fast" },
      problem: expect.stringContaining("no longer fit this version of the plugin"),
    });
    const again = await save(1, { mode: "fast" });
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: 'Check "mode" and try again.' });
    expect(await entry(id)).toMatchObject({ defaults: { count: 2 } });
    expect((await request({ id, expectedRevision: 0, values: { count: 3 } })).status).toBe(200);
    expect((await save(1, { mode: "slow" })).status).toBe(200);
    const repaired = await entry(agent);
    expect(repaired).toMatchObject({ workspace: { mode: "slow" } });
    expect(repaired).not.toHaveProperty("problem");
  } finally {
    await site.close();
  }
}, 30000);

test("unconfigured agent forms remain editable and removed settings survive unrelated saves", async () => {
  const site = await pluginFixture();
  const agent = "agent-provider:sample";
  const entry = {
    definition: definePlugin({
      kind: "agent-provider",
      name: "sample",
      apiVersion: 1,
      implementationVersion: "1",
      needs: [],
      settings: {
        schemaVersion: 1,
        scope: "workspace",
        schema: { type: "object", properties: { mode: { type: "string" } }, required: ["mode"] },
      },
    }),
  };
  site.installations.push(entry);
  const request = (body?: unknown) =>
    fetch(site.origin + "/api/settings/plugins", {
      method: body ? "PUT" : "GET",
      headers: {
        cookie: site.adminCookie,
        origin: site.origin,
        "x-paws-csrf": site.adminCsrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  try {
    const first = await request();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ id: agent, schema: entry.definition.settings!.schema }),
      ]),
    });
    const save = (plugin: string, expectedRevision: number, values: unknown) =>
      request({ id: plugin, expectedRevision, values });
    expect((await save(id, 0, { count: 3 })).status).toBe(200);
    expect((await save(agent, 0, { mode: false })).status).toBe(400);
    expect((await save(agent, 0, { mode: "saved" })).status).toBe(200);
    site.installations.pop();
    const removed = await request();
    expect(removed.status).toBe(200);
    expect(await removed.text()).not.toContain(agent);
    expect((await save(agent, 1, { mode: "replacement" })).status).toBe(400);
    expect((await save(id, 1, { count: 4 })).status).toBe(200);
    site.installations.push(entry);
    expect(await (await request()).json()).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ id: agent, workspace: { mode: "saved" } }),
      ]),
    });
  } finally {
    await site.close();
  }
}, 30000);

test("a plugin that can't start is listed with its reason and log for admins only", async () => {
  const exporter = definePlugin({
    kind: "exporter",
    name: "files",
    apiVersion: 1,
    implementationVersion: "1.2.0",
    needs: [],
  });
  const stopped = {
    id: "exporter:files",
    package: "@acme/paws-files",
    label: "Files",
    version: "1.2.0",
    state: "failed" as const,
    problem: "The plugin failed to start.",
    runningVersion: null,
    definition: exporter,
    ownSettings: false,
  };
  const site = await pluginFixture(async () => ({ plugins: [stopped], removed: [id] }));
  const read = async (query: string, member = false) => {
    const response = await fetch(site.origin + "/api/settings/plugins" + query, {
      headers: { cookie: member ? site.cookie : site.adminCookie },
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  try {
    // Why: The fake VM provider is gone from the packages, so it no longer has a page.
    const { entries } = (await read("")).body as { entries: object[] };
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "exporter:files",
      label: "Files",
      package: "@acme/paws-files",
      state: "failed",
      reason: "The plugin failed to start.",
    });
    expect(await read("", true)).toEqual({ status: 200, body: { entries: [] } });
    expect(await read("?log=exporter:files")).toEqual({ status: 200, body: { log: [] } });
    expect((await read("?log=exporter:files", true)).status).toBe(403);
    expect((await read("?health=1")).body).toEqual({ health: {} });
    expect((await read("?health=1", true)).status).toBe(403);
  } finally {
    await site.close();
  }
}, 30000);

const listed = (name: string, changingTools: string[]) => ({
  id: "extension:" + name,
  package: "@acme/" + name,
  label: name,
  version: "1.0.0",
  state: "running" as const,
  problem: null,
  runningVersion: "1.0.0",
  definition: definePlugin({
    ...{ kind: "extension", name, apiVersion: 1, implementationVersion: "1.0.0" },
    needs: changingTools.length ? ["tools.write"] : [],
  }),
  ...{ ownSettings: false, changingTools },
});

test("only an admin allows a plugin's tools to change things, and two at once conflict", async () => {
  const plugins = [listed("findings", ["file_issue"]), listed("reader", [])];
  const site = await pluginFixture(async () => ({ plugins, removed: [] }));
  const allow = async (name: string, expectedRevision: number, member = false) => {
    const response = await fetch(site.origin + "/api/settings/plugins", {
      method: "PUT",
      headers: {
        cookie: member ? site.cookie : site.adminCookie,
        origin: site.origin,
        "x-paws-csrf": member ? site.csrfToken : site.adminCsrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "extension:" + name, changes: true, expectedRevision }),
    });
    return response.status;
  };
  const shown = async () => {
    const response = await fetch(site.origin + "/api/settings/plugins", {
      headers: { cookie: site.adminCookie },
    });
    const { switches } = (await response.json()) as { switches: { entries: { id: string }[] } };
    return switches.entries.filter((entry) => entry.id.startsWith("extension:"));
  };
  const findings = { id: "extension:findings", label: "findings", enabled: true };
  const reader = { id: "extension:reader", label: "reader", enabled: true };
  try {
    expect(await shown()).toEqual([
      { ...findings, changes: { allowed: false, tools: ["file_issue"] } } as never,
      reader,
    ]);
    expect(await allow("findings", 0, true)).toBe(403);
    expect(await allow("reader", 0)).toBe(400);
    expect((await Promise.all([allow("findings", 0), allow("findings", 0)])).sort()).toEqual([
      200, 409,
    ]);
    expect(await shown()).toEqual([
      { ...findings, changes: { allowed: true, tools: ["file_issue"] } } as never,
      reader,
    ]);
    const audited = await site.db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
    expect(audited.map(({ subject }) => subject)).toContain(
      "Allowed changes by extension:findings",
    );
  } finally {
    await site.close();
  }
}, 30000);

test("the steps that wait for a plugin hear at once that an admin switched it", async () => {
  const heard: string[] = [];
  const switched = async (workspaceId: string) => void heard.push(workspaceId);
  const plugins = [listed("deploys", [])];
  const packages = async () => ({ plugins, removed: [] });
  const site = await pluginFixture(packages, undefined, [], { switched });
  const turn = async (enabled: boolean, expectedRevision: number) => {
    const response = await fetch(site.origin + "/api/settings/plugins", {
      method: "PUT",
      headers: {
        ...{ cookie: site.adminCookie, origin: site.origin, "x-paws-csrf": site.adminCsrfToken },
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "extension:deploys", enabled, expectedRevision }),
    });
    return response.status;
  };
  try {
    expect([await turn(false, 0), await turn(false, 0), await turn(true, 1)]).toEqual([
      200, 409, 200,
    ]);
    expect(heard).toEqual(["workspace", "workspace"]);
  } finally {
    await site.close();
  }
}, 30000);

test("a plugin's health is its worst check", () => {
  const about = { id: "vm-provider:harbor", checkedAt: 5 };
  const checks = [
    { ok: true, detail: "Version 1.0.0 is running.", plugin: about },
    { ok: false, detail: "The key was refused.", fix: "Save a new key.", plugin: about },
    { ok: true, warn: true, detail: "Little space.", plugin: about },
    { ok: false, detail: "No plugin." },
  ];
  expect(pluginHealth(checks)).toEqual({
    "vm-provider:harbor": {
      state: "failing",
      checkedAt: 5,
      text: "The key was refused.",
      fix: "Save a new key.",
    },
  });
});
