import { expect, test } from "bun:test";
import { definePlugin } from "../src/plugins";
import { pluginFixture } from "./plugin-admin-fixture";

const id = "vm-provider:fake";
test("with the experimental switch off, only the GitHub Issues choice and the VM providers are available", async () => {
  const site = await pluginFixture(false);
  const request = (method: string, body?: unknown, member = false) =>
    fetch(site.origin + "/api/settings/plugins", {
      method,
      headers: {
        cookie: member ? site.cookie : site.adminCookie,
        origin: site.origin,
        "x-paws-csrf": member ? site.csrfToken : site.adminCsrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const change = { repository: "acme/web", githubIssues: true };
  try {
    const shown = await (await request("GET", undefined, true)).json();
    expect(shown).toEqual({
      admin: false,
      pluginSystem: false,
      repositories: ["acme/web"],
      entries: [],
    });
    expect((await request("POST", change, true)).status).toBe(403);
    expect((await request("POST", change)).status).toBe(200);
    expect(await (await request("GET")).json()).toEqual({
      pluginSystem: false,
      admin: true,
      repositories: ["acme/web"],
      entries: [],
      githubIssues: ["acme/web"],
    });
    expect((await request("PUT", { id, expectedRevision: 0, values: {} })).status).toBe(404);
    const binding = { id, slot: "access", version: 0, secret: "private-marker" };
    expect((await request("POST", binding)).status).toBe(404);
  } finally {
    await site.close();
  }
}, 30000);

test("installed provider settings validate on save, resolve trusted main and never echo bindings", async () => {
  const site = await pluginFixture();
  const request = (
    method: string,
    body?: unknown,
    member = false,
    query = "",
    csrf = member ? site.csrfToken : site.adminCsrfToken,
  ) =>
    fetch(site.origin + "/api/settings/plugins" + query, {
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
    const data = await (await request("GET", undefined, true)).json();
    expect(data).toMatchObject({
      admin: false,
      entries: [
        { id, revision: 0, effective: { allow: true, count: 2 }, sources: { count: "default" } },
      ],
    });
    const change = { repository: "acme/web", githubIssues: true };
    expect((await request("POST", change, true)).status).toBe(403);
    expect((await request("POST", change, false, "", "wrong")).status).toBe(403);
    expect((await request("POST", { ...change, repository: "other/app" })).status).toBe(403);
    expect(await (await request("GET")).json()).toMatchObject({ githubIssues: [] });
    expect((await request("POST", change)).status).toBe(200);
    expect(await (await request("GET")).json()).toMatchObject({ githubIssues: ["acme/web"] });
    expect((await request("POST", { ...change, githubIssues: false })).status).toBe(200);
    const save = { id, expectedRevision: 0, values: { allow: false, count: 3 } };
    expect((await request("PUT", save, true)).status).toBe(403);
    expect((await request("PUT", save, false, "", "wrong")).status).toBe(403);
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
    expect((await request("GET", undefined, false, "?repository=another/project")).status).toBe(
      403,
    );
    const repo = await (await request("GET", undefined, false, "?repository=acme/web")).json();
    expect(repo).toMatchObject({
      entries: [
        {
          revision: 1,
          effective: { allow: false, count: 4 },
          sources: { allow: "workspace", count: "trusted-main" },
        },
      ],
    });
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
      entries: [{ bindings: [{ id: "access", version: 0 }] }],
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
  const request = (body?: unknown, query = "") =>
    fetch(site.origin + "/api/settings/plugins" + query, {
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
    expect(await entry(id)).toMatchObject({ effective: { count: 2 } });
    expect((await request({ id, expectedRevision: 0, values: { count: 3 } })).status).toBe(200);
    expect((await save(1, { mode: "slow" })).status).toBe(200);
    const repaired = await entry(agent);
    expect(repaired).toMatchObject({ effective: { mode: "slow" } });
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
      configuration: { schemaVersion: 1, repoOverrideKeys: [] },
      configSchema: {
        type: "object",
        properties: { mode: { type: "string" } },
        required: ["mode"],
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
        expect.objectContaining({ id: agent, schema: entry.definition.configSchema }),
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
        expect.objectContaining({ id: agent, effective: { mode: "saved" } }),
      ]),
    });
  } finally {
    await site.close();
  }
}, 30000);
