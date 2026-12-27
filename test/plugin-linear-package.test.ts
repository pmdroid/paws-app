import { afterAll, expect, test } from "bun:test";
import {
  LinearHttpError,
  linearEngineOf,
  LinearReconnectError,
  useLinearEngine,
} from "../src/linear";
import {
  INSTALLED_AUTHORIZE,
  installLinear,
  LINEAR_AUTHORIZE,
  linearAnswers,
  linearInstallation,
  openInstallation,
} from "./linear-installation";
import { packagedPlugin } from "./packaged-plugin";

afterAll(() => useLinearEngine(null));

test("Paws knows the errors of an installed copy, and refuses a copy made for another Paws", async () => {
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

test("Paws signs people in with an installed copy of Linear", async () => {
  const { home, cookies } = await linearInstallation({ change: (db) => installLinear(db) });
  linearAnswers(400, { error: "invalid_grant" });
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  const signIn = await paws.get("/auth/linear", cookies.ada);
  expect(signIn.headers.get("location")).toContain(INSTALLED_AUTHORIZE);
});

test("when an installed copy of Linear can't start, Paws signs people in with its own", async () => {
  const broken = () => 'throw new Error("broken");';
  const { home, cookies } = await linearInstallation({ change: (db) => installLinear(db, broken) });
  linearAnswers(400, { error: "invalid_grant" });
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  const signIn = await paws.get("/auth/linear", cookies.ada);
  expect(signIn.headers.get("location")).toContain(LINEAR_AUTHORIZE);
});
