import { afterEach, beforeEach, expect, test } from "bun:test";
import { withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import type { Db } from "../db";
import { definePlugin, PluginSettingsChanged } from "../plugins";
import {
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
const read = (workspaceId: string | null) =>
  db.run((q) => readPluginSettingsSteps(q, { definition: cloud, workspaceId }));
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

test("a form opened before another admin's save is refused, also when only a shared value changed", async () => {
  await save({ zone: "north", test: true }, "one", 0);
  const opened = await read("two");
  expect(opened).toEqual({ revision: 1, values: { test: true } });
  await save({ test: false }, "one", 2);
  await expect(save({ zone: "south" }, "two", opened.revision)).rejects.toThrow(
    PluginSettingsChanged,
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
