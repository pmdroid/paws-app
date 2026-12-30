import { expect, test } from "bun:test";
import { PLUGIN_API_VERSION, type IssueSource } from "../src/plugins/api";
import { join } from "node:path";
import { packagedPlugin } from "./packaged-plugin";

test("the built Linear package returns the source directly through the public API", async () => {
  const { default: create } = (await packagedPlugin("linear")) as { default: () => IssueSource };
  const source = create();
  expect(source.definition.apiVersion).toBe(PLUGIN_API_VERSION);
  expect(source.identify).toBeDefined();
  expect(source).not.toHaveProperty("signIn");
  expect(source).not.toHaveProperty("signedIn");
  expect(source).not.toHaveProperty("engine");
  expect(source).not.toHaveProperty("engineVersion");
  expect(await source.webhookReady!()).toBe(false);
  for (const method of [
    source.sessionStart?.start,
    source.member,
    source.testIssues,
    source.receive,
  ])
    expect(typeof method).toBe("function");
});

test("Paws ships no Linear client, sign-in or tracker of its own", async () => {
  const entrypoints = [join(import.meta.dir, "../src/index.ts")];
  const built = await Bun.build({ entrypoints, target: "bun" });
  const code = await built.outputs[0]!.text();
  expect(code).not.toContain("packages/plugin-linear/");
  const engine = ["createLinearSource", "createLinearTracker", "createLinearBrowserSignIn"];
  for (const name of engine) expect(code).not.toContain(`function ${name}(`);
});
