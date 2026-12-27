import { afterEach, beforeEach, expect, test } from "bun:test";
import { withoutForeignKeys } from "../../test/pglite-fixtures";
import { saveOldSnapshots } from "../../test/plugin-values";
import { tempStore } from "../../test/pglite";
import { exeDevVmDefinition, boatVmDefinition } from "../../test/vm-providers";
import { SETTINGS_SECTIONS } from "../config";
import { updateSetting, updateSettingSectionsSteps, type Db } from "../db";
import { setJournalSink } from "../journal";
import { definePlugin, type PluginDefinition } from "../plugins";
import {
  movePluginSettingsSteps,
  pluginSettingsRowSteps,
  readPluginSettingsSteps,
  savePluginSettingsSteps,
  startupPluginSettingsSteps,
  vmPluginValuesSteps,
  type PluginValues,
} from "./index";

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await tempStore());
  await withoutForeignKeys(db);
});
afterEach(() => close());

const move = () => db.transaction((q) => movePluginSettingsSteps(q));
const settingRows = () =>
  db.run((q) => q.all(q.orm.select().from(q.t.setting).orderBy(q.t.setting.key)));

/* Why: The three places where an older Paws kept what now belongs to one plugin. */
async function oldSettings() {
  await db.transaction((q) =>
    updateSettingSectionsSteps(q, SETTINGS_SECTIONS, () => ({
      issue_vm: { exe_dev_image: true, boat_prepare_snapshot: false },
      vm_options: {
        installation: { cloud: { test: true } },
        "workspace:one": { cloud: { zone: "north" } },
      },
    })),
  );
  await updateSetting(db, "plugin-configuration.v1:one", () =>
    JSON.stringify({
      revision: 4,
      values: { "vm-provider:cloud": { count: 2 }, "stage:gone": { a: 1 } },
    }),
  );
  await saveOldSnapshots(db, "one", { boat: "bsh_1", cloud: "" });
}

const cloud = definePlugin({
  kind: "vm-provider",
  name: "cloud",
  apiVersion: 1,
  implementationVersion: "1",
  needs: [],
  vm: { label: "Cloud" },
  settings: {
    schemaVersion: 1,
    scope: "workspace",
    schema: {
      type: "object",
      properties: {
        test: { type: "boolean" },
        zone: { type: "string", pattern: "^[a-z]+$" },
        count: { type: "integer" },
      },
      required: ["zone"],
    },
    secrets: [{ id: "token", credentialKind: "api-token", label: "Key" }],
    fields: [{ id: "test", label: "Test", scope: "installation" }],
  },
});
const read = (workspaceId: string | null, definition: PluginDefinition = cloud) =>
  db.run((q) => readPluginSettingsSteps(q, { definition, workspaceId }));
const save = (values: PluginValues, workspaceId: string | null, expectedRevision?: number) =>
  db.transaction((q) =>
    savePluginSettingsSteps(q, {
      definition: cloud,
      workspaceId,
      now: 2,
      expectedRevision,
      next: (current) => ({ ...current, ...values }),
    }),
  );

test("values from all three older places move to one row for each plugin and workspace, once", async () => {
  await oldSettings();
  const before = await settingRows();
  await Promise.all([move(), move()]);
  expect(await read("one")).toEqual({
    revision: 2,
    values: { test: true, zone: "north", count: 2 },
  });
  expect((await read("two")).values).toEqual({ test: true });
  expect((await read("one", boatVmDefinition)).values).toEqual({
    prepareSnapshot: false,
    snapshot: "bsh_1",
  });
  expect((await read("two", boatVmDefinition)).values).toEqual({ prepareSnapshot: false });
  expect((await read(null, exeDevVmDefinition)).values).toEqual({ exeDevImage: true });
  // Why: A plugin that isn't installed right now can come back, and then finds its values.
  const gone = await db.run((q) => pluginSettingsRowSteps(q, "stage:gone", "one"));
  expect(gone.values).toEqual({ a: 1 });
  expect(await settingRows()).toEqual(expect.arrayContaining(before));

  await save({ zone: "south" }, "one");
  await move();
  expect((await read("one")).values).toEqual({ test: true, zone: "south", count: 2 });
});

test("a move that fails saves nothing, and the next start moves everything", async () => {
  await oldSettings();
  const before = await settingRows();
  const failed = db.transaction(function* (q) {
    yield* movePluginSettingsSteps(q);
    throw new Error("the start stopped here");
  });
  await expect(failed).rejects.toThrow("stopped here");
  expect(await settingRows()).toEqual(before);
  await move();
  expect((await read("one")).values).toEqual({ test: true, zone: "north", count: 2 });
});

test("a row that can't be read stays where it is and holds up no other plugin", async () => {
  await oldSettings();
  await updateSetting(db, "plugin-configuration.v1:two", () => "{ broken");
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    await move();
  } finally {
    restore();
  }
  expect(lines.join()).toContain("plugin-configuration.v1:two");
  expect(lines.join()).not.toContain("broken");
  expect((await read("one")).values).toMatchObject({ count: 2 });
  const rows = await settingRows();
  expect(rows).toContainEqual(
    expect.objectContaining({ key: "plugin-configuration.v1:two", value: "{ broken" }),
  );
});

test("a form opened before another admin's save is refused, also when only a shared value changed", async () => {
  await save({ zone: "north", test: true }, "one", 0);
  const opened = await read("two");
  expect(opened).toEqual({ revision: 1, values: { test: true } });
  await save({ test: false }, "one", 2);
  await expect(save({ zone: "south" }, "two", opened.revision)).rejects.toThrow(
    "revision conflict",
  );
  expect(await read("two")).toEqual({ revision: 2, values: { test: false } });
  await expect(save({ zone: "south" }, null)).rejects.toThrow("require a workspace");
});

test("a VM gets only saved values that still fit, and a plugin with startup settings keeps its own", async () => {
  await save({ zone: "north", count: 2 }, "one");
  const startup = await db.run(startupPluginSettingsSteps);
  await save({ zone: "UP", count: 3, retired: "x" }, "one");
  const values = (definition = cloud, from?: typeof startup) =>
    db.run((q) => vmPluginValuesSteps(q, { definition, workspaceId: "one" }, from));
  expect(await values()).toEqual({ values: { count: 3 }, complete: false });
  const strict = { ...cloud, settings: { ...cloud.settings!, restartRequired: true } };
  expect(await values(strict, startup)).toEqual({
    values: { zone: "north", count: 2 },
    complete: true,
  });
});
