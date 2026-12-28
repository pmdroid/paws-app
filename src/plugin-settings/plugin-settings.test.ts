import { afterEach, beforeEach, expect, test } from "bun:test";
import { withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { updateSetting, type Db } from "../db";
import { definePlugin, type PluginDefinition } from "../plugins";
import {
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

test("a plugin that was removed finds its own values again, and nothing else changes them", async () => {
  await save({ zone: "north", test: true }, "one", 0);
  const row = () => db.run((q) => pluginSettingsRowSteps(q, "vm-provider:cloud", "one"));
  const before = await row();
  // Why: Paws doesn't know which settings a missing plugin has, so its row stays as it is.
  expect(before.values).toMatchObject({ zone: "north" });
  await updateSetting(db, "plugin-configuration.v1:one", () =>
    JSON.stringify({ revision: 4, values: { "vm-provider:cloud": { count: 2 } } }),
  );
  expect(await row()).toEqual(before);
  expect(await read("one")).toEqual({ revision: 2, values: { test: true, zone: "north" } });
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
