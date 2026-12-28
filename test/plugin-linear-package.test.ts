import { expect, test } from "bun:test";
import { linearEngineOf, isLinearSource } from "../src/linear";
import { join } from "node:path";
import { packagedPlugin } from "./packaged-plugin";

test("the built Linear package supplies only the source factory and requires a matching version", async () => {
  const { default: create } = (await packagedPlugin("linear")) as { default: () => object };
  const plugin = create();
  const engine = linearEngineOf(plugin)!;
  expect(Object.keys(engine)).toEqual(["createLinearSource"]);
  const source = engine.createLinearSource({});
  expect(isLinearSource(source)).toBe(true);
  expect(source.identify).toBeDefined();
  expect(source).not.toHaveProperty("signIn");
  expect(source).not.toHaveProperty("signedIn");
  expect(await source.webhookSecrets()).toEqual([]);
  expect(linearEngineOf({ ...plugin, engine: {} })).toBeNull();
  expect(linearEngineOf({ ...plugin, engineVersion: 1 })).toBeNull();
});

test("Paws ships no Linear client, sign-in or tracker of its own", async () => {
  const entrypoints = [join(import.meta.dir, "../src/index.ts")];
  const built = await Bun.build({ entrypoints, target: "bun" });
  const code = await built.outputs[0]!.text();
  expect(code).toContain("packages/plugin-linear/src/linear/webhook.ts");
  const engine = ["createLinearSource", "createLinearTracker", "createLinearBrowserSignIn"];
  for (const name of engine) expect(code).not.toContain(`function ${name}(`);
});
