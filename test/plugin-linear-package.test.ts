import { afterAll, expect, test } from "bun:test";
import {
  LinearHttpError,
  linearEngineOf,
  LinearReconnectError,
  useLinearEngine,
} from "../src/linear";
import { join } from "node:path";
import { linearFromSource } from "./linear-engine";
import { linearAnswers, linearInstallation, openInstallation } from "./linear-installation";
import { packagedPlugin } from "./packaged-plugin";

afterAll(() => useLinearEngine(linearFromSource));

test("Paws knows the errors of the installed package, and refuses one made for another Paws", async () => {
  const { default: create } = (await packagedPlugin("linear")) as { default: () => object };
  const plugin = create();
  const engine = linearEngineOf(plugin)!;
  const auth = {
    hasToken: async () => true,
    ensureFresh: async () => "token",
    forceRefresh: async () => "token",
  };
  const refuses = async () => new Response("{}", { status: 404 });
  const client = engine.createLinearClient({ auth, fetch: refuses });
  const error = await client.query("query Viewer { viewer { id } }").catch((caught) => caught);
  expect(error).toBeInstanceOf(LinearHttpError);
  expect(error).not.toBeInstanceOf(LinearReconnectError);
  const partial = { ...engine, createLinearSource: undefined };
  expect(linearEngineOf({ ...plugin, engine: partial })).toBeNull();
  expect(linearEngineOf({ ...plugin, engineVersion: 2 })).toBeNull();
});

test("Paws signs people in with the code of the installed package", async () => {
  const own = "https://linear.example/oauth/authorize";
  const linear = (code: string) => code.replaceAll("https://linear.app/oauth/authorize", own);
  const { home, cookies } = await linearInstallation({ linear });
  linearAnswers(400, { error: "invalid_grant" });
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  const signIn = await paws.get("/auth/linear", cookies.ada);
  expect(signIn.headers.get("location")).toContain(own);
});

test("Paws ships no Linear client, sign-in or tracker of its own", async () => {
  const entrypoints = [join(import.meta.dir, "../src/index.ts")];
  const built = await Bun.build({ entrypoints, target: "bun" });
  const code = await built.outputs[0]!.text();
  expect(code).toContain("packages/plugin-linear/src/linear/webhook.ts");
  const engine = ["createLinearSource", "createLinearTracker", "createLinearBrowserSignIn"];
  for (const name of engine) expect(code).not.toContain(`function ${name}(`);
});
