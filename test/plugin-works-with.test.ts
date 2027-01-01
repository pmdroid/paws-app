import { expect, test } from "bun:test";
import mcp from "../packages/plugin-mcp/src/index";
import { parsePluginManifest } from "../src/plugin-packages/manifest";
import {
  BACKGROUND_HELPERS,
  createPluginRegistry,
  definePlugin,
  PLUGIN_API_VERSION,
  type WorksWith,
} from "../src/plugins";
import { extension } from "../src/plugins/api";
import type { EntryTools } from "../src/settings";
import { readSkips } from "../src/settings/works-with";
import { pluginFixture } from "./plugin-admin-fixture";

const ID = "extension:desk";
const MCP = "extension:mcp";
const entry = {
  value: {
    ...{ id: "logs", url: "https://logs.example.test/mcp", tools: [], roles: ["helper"] },
  },
  must: { roles: ["helper"] },
};
const LINES: WorksWith[] = [
  { with: BACKGROUND_HELPERS, label: "Background helpers", for: "Reads the tickets." },
  { with: "vm-provider:fake", label: "Fake VMs", for: "Runs the work.", optional: true },
  { with: MCP, label: "Logs", for: "Reads the logs.", optional: true, entry },
];
const desk = (worksWith: readonly WorksWith[] = LINES) =>
  extension({
    definition: {
      ...{ kind: "extension", name: "desk", apiVersion: PLUGIN_API_VERSION },
      ...{ implementationVersion: "1.0.0", needs: [], worksWith },
    },
  }).definition;
const tools = (mcp as never as () => { definition: ReturnType<typeof desk> })().definition;
type Line = { key: string; state: string; text?: string; add?: object; skipped: boolean };

const packaged = (definition: ReturnType<typeof desk>, state = "running") => ({
  ...{ id: `${definition.kind}:${definition.name}`, package: `@acme/paws-${definition.name}` },
  ...{ label: definition.name, version: "1.0.0", problem: null, runningVersion: "1.0.0" },
  ...{ definition, ownSettings: false, state: state as "running" },
});

async function site({
  installed = [packaged(desk()), packaged(tools)],
  removed = [] as string[],
} = {}) {
  const now = { installed, removed, helpers: false, tools: "untested" as EntryTools };
  const fixture = await pluginFixture(
    async () => ({ plugins: now.installed, removed: now.removed }),
    undefined,
    installed.flatMap(({ definition, state }) => (state === "running" ? [{ definition }] : [])),
    { helpersReady: async () => now.helpers, entryTools: async () => now.tools },
  );
  const send = (method: string, body?: unknown, member = false) =>
    fetch(fixture.origin + "/api/settings/plugins", {
      method,
      headers: {
        ...{ cookie: member ? fixture.cookie : fixture.adminCookie, origin: fixture.origin },
        "x-paws-csrf": member ? fixture.csrfToken : fixture.adminCsrfToken,
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const entries = async () => {
    const answer = await send("GET");
    expect(answer.status).toBe(200);
    return ((await answer.json()) as { entries: { id: string; worksWith?: Line[] }[] }).entries;
  };
  const lines = async () => (await entries()).find(({ id }) => id === ID)!.worksWith!;
  const states = async () => (await lines()).map(({ state }) => state);
  let revision = 0;
  const servers = async (list: object[]) => {
    const saved = await send("PUT", {
      ...{ id: MCP, expectedRevision: revision, values: { servers: list } },
    });
    expect(saved.status).toBe(200);
    revision += 1;
  };
  return { ...fixture, now, send, entries, lines, states, servers };
}

test("each line shows the one step that is left, and goes back when the other plugin leaves", async () => {
  const { now, send, entries, lines, states, servers, close } = await site();
  try {
    expect(await states()).toEqual(["helpers", "ready", "add"]);
    expect((await entries()).filter(({ worksWith }) => worksWith).map(({ id }) => id)).toEqual([
      ID,
    ]);
    now.helpers = true;
    const [helpers, , logs] = await lines();
    expect(helpers!.state).toBe("ready");
    expect(logs).toMatchObject({
      key: `${MCP}#logs`,
      add: { list: "servers", value: entry.value },
    });

    const other = { ...entry.value, id: "docs", tools: ["read"], roles: ["reviewer"] };
    await servers([other]);
    expect((await states())[2]).toBe("add");
    await servers([other, { ...entry.value, roles: [] }]);
    expect((await lines())[2]).toMatchObject({
      state: "change",
      text: "“logs” in mcp still needs Roles: helper.",
    });
    await servers([other, { ...entry.value, enabled: false }]);
    expect((await lines())[2]).toMatchObject({ state: "change" });
    // Why: More roles than asked for are fine.
    await servers([other, { ...entry.value, roles: ["reviewer", "helper"] }]);
    expect((await lines())[2]).toMatchObject({ state: "key" });
    const key = { id: MCP, slot: "server-logs", version: 0, secret: "example-key" };
    expect((await send("POST", key)).status).toBe(200);
    for (const [tried, state] of [
      ["untested", "test"],
      ["unavailable", "test"],
      ["none", "change"],
      ["ready", "ready"],
    ] as const) {
      now.tools = tried;
      expect((await states())[2]).toBe(state);
    }

    now.removed = [MCP];
    expect((await states())[2]).toBe("install");
  } finally {
    await close();
  }
}, 30000);

test("a full list takes no entry, and a plugin that is off is turned on first", async () => {
  const { send, lines, states, servers, close } = await site();
  try {
    await servers(
      Array.from({ length: 12 }, (_, at) => ({
        ...entry.value,
        id: "full" + String.fromCharCode(97 + at),
      })),
    );
    const [, , logs] = await lines();
    expect(logs).toMatchObject({
      state: "unfit",
      text: "The list in mcp is full. Remove an entry first.",
    });
    expect(logs).not.toHaveProperty("add");
    expect((await send("PUT", { id: MCP, enabled: false, expectedRevision: 0 })).status).toBe(200);
    expect((await states())[2]).toBe("turn_on");
  } finally {
    await close();
  }
}, 30000);

test("an entry that the other plugin doesn't take can't be added", async () => {
  const wrong = { value: { id: "logs", site: "eu" } };
  const { lines, close } = await site({
    installed: [packaged(desk([{ ...LINES[2]!, entry: wrong }])), packaged(tools)],
  });
  try {
    const [line] = await lines();
    expect(line).toMatchObject({
      state: "unfit",
      text: "This version of mcp doesn’t take this entry.",
    });
    expect(line).not.toHaveProperty("add");
  } finally {
    await close();
  }
}, 30000);

test("a plugin that isn't running yet, is off or can't start still shows its list", async () => {
  for (const state of ["waiting_for_restart", "failed"]) {
    const { send, states, close } = await site({
      installed: [packaged(desk(), state), packaged(tools, state)],
    });
    try {
      expect((await states())[2]).toBe(state === "failed" ? "open" : "restart");
      const off = await send("PUT", { id: ID, enabled: false, expectedRevision: 0 });
      if (off.status === 200) expect(await states()).toHaveLength(3);
    } finally {
      await close();
    }
  }
}, 30000);

test("a skipped line stays skipped until it is brought back, and only an admin sees or skips it", async () => {
  const { db, send, lines, close } = await site();
  try {
    const skip = { id: ID, line: `${MCP}#logs`, skipped: true };
    expect((await send("PUT", skip, true)).status).toBe(403);
    expect(await (await send("GET", undefined, true)).json()).toEqual({ entries: [] });
    expect((await send("PUT", { ...skip, line: "extension:other" })).status).toBe(400);
    const saved = await send("PUT", skip);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ saved: true });
    // Why: It is saved in the database, so another Paws process reads the same.
    expect(await readSkips(db, "workspace")).toEqual({ [ID]: [`${MCP}#logs`] });
    expect((await lines()).map(({ skipped }) => skipped)).toEqual([false, false, true]);
    expect((await send("PUT", { ...skip, skipped: false })).status).toBe(200);
    expect((await lines()).some(({ skipped }) => skipped)).toBe(false);
  } finally {
    await close();
  }
}, 30000);

const manifest = (worksWith: unknown) =>
  new TextEncoder().encode(
    JSON.stringify({
      ...{ format: 1, apiVersion: PLUGIN_API_VERSION, package: "@acme/paws-desk" },
      ...{ version: "1.0.0", label: "Desk", kind: "extension", id: "desk", worksWith },
      ...{ needs: [], events: ["branch.checked"], entry: "index.js", sha256: "0".repeat(64) },
    }),
  );

test("a list that holds a secret, a duplicate or an unknown shape is refused", () => {
  const refused = (worksWith: unknown) => {
    const definition = definePlugin({ ...desk(), worksWith } as never);
    expect(() => createPluginRegistry([{ definition }])).toThrow('Plugin "desk": Its worksWith');
    expect(() => parsePluginManifest(manifest(worksWith))).toThrow(/works with|worksWith/i);
  };
  const logs = LINES[2]!;
  const withValue = (value: object) => [{ ...logs, entry: { value } }];
  refused([]);
  refused([logs, logs]);
  refused([{ ...logs, for: "<b>now</b>" }]);
  refused([{ ...logs, label: "" }]);
  refused(withValue({ id: "logs", token: "example" }));
  refused(withValue({ id: "logs", more: [{ api_key: "example" }] }));
  refused([{ ...LINES[0]!, entry }]);
  refused(Array.from({ length: 13 }, (_, at) => ({ ...logs, with: `extension:a${at}` })));
  expect(() => createPluginRegistry([{ definition: desk() }])).not.toThrow();
  expect(parsePluginManifest(manifest(LINES)).worksWith).toEqual(LINES);
});
