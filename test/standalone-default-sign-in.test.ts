import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFile } from "../src/credentials";
import { storedSignInSteps, type Db } from "../src/db";
import { startPaws } from "../src/index";
import { defaultSignIn } from "../src/workspace";
import { githubSignIn } from "./github-sign-in";
import { migratedHome, tempHome, withHomeStore } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";

const LINEAR_WORKSPACE =
  "INSERT INTO workspace (id, linear_organization_id, name, created_at) VALUES ('w', 'org', 'Acme', 1)";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const stored = (db: Db) => sqlRows(db, "SELECT mode, sign_in FROM workspace_mode");
const LINEAR = [{ mode: "connected", sign_in: "linear" }];

async function fixture() {
  const { db, close } = await tempStore();
  closers.push(close);
  const secrets = join(tempHome(), "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  return { db, secrets, choose: (saved = false) => defaultSignIn(db, secrets, async () => saved) };
}

test("a new Paws signs in with GitHub and stores nothing", async () => {
  const { db, choose } = await fixture();
  expect(await choose()).toBe("github");
  expect(await stored(db)).toEqual([]);
});

test("a workspace made by a Linear sign-in keeps Linear", async () => {
  const { db, choose } = await fixture();
  await sqlRun(db, "INSERT INTO workspace_mode (id, mode) VALUES (1, 'connected')");
  await sqlRun(db, LINEAR_WORKSPACE);
  expect(await choose()).toBe("linear");
  expect(await stored(db)).toEqual(LINEAR);
  await sqlRun(db, "DELETE FROM workspace");
  expect(await choose()).toBe("linear");
});

for (const name of ["linear-oauth.json", "linear-browser-client.json", "linear-setup-pending"])
  test(`a Linear setup before the first sign-in keeps Linear: ${name}`, async () => {
    const { db, secrets, choose } = await fixture();
    writeSecretFile(join(secrets, name), "{}");
    expect(await choose()).toBe("linear");
    expect(await stored(db)).toEqual(LINEAR);
  });

test("a saved Linear sign-in without a workspace keeps Linear", async () => {
  const { db, choose } = await fixture();
  expect(await choose(true)).toBe("linear");
  expect(await stored(db)).toEqual(LINEAR);
});

test("a workspace with GitHub sign-in stays with GitHub, also with the Linear plugin", async () => {
  const { db, secrets, choose } = await fixture();
  const { principal } = await githubSignIn(db, secrets);
  await sqlRun(
    db,
    `INSERT INTO issue_source_install (id, workspace_id, source, instance, state, account_id, connected_at, created_at, updated_at) VALUES ('s', '${principal.workspaceId}', 'linear', 'org', 'connected', 'org', 1, 1, 1)`,
  );
  writeSecretFile(join(secrets, "linear-client.json"), "{}");
  expect(await choose(true)).toBe("github");
  expect(await stored(db)).toEqual([{ mode: "connected", sign_in: null }]);
});

test("an abandoned Linear setup doesn't lock out a workspace with GitHub sign-in", async () => {
  const { db, secrets, choose } = await fixture();
  writeSecretFile(join(secrets, "linear-setup-pending"), "{}");
  expect(await choose()).toBe("linear");
  await githubSignIn(db, secrets);
  expect(await stored(db)).toEqual(LINEAR);
  expect(await choose()).toBe("github");
  expect(await db.run(storedSignInSteps)).toBe("github");
});

test("a workspace decides without opening the saved Linear sign-in", async () => {
  const unreadable = () => Promise.reject(new Error("Unreadable"));
  const linear = await fixture();
  await sqlRun(linear.db, LINEAR_WORKSPACE);
  expect(await defaultSignIn(linear.db, linear.secrets, unreadable)).toBe("linear");
  const github = await fixture();
  await githubSignIn(github.db, github.secrets);
  expect(await defaultSignIn(github.db, github.secrets, unreadable)).toBe("github");
});

for (const existing of [false, true])
  test(`a start without PAWS_SIGN_IN, existing Linear installation=${existing}`, async () => {
    const home = existing ? await migratedHome() : tempHome();
    if (existing) await withHomeStore(home, (db) => sqlRun(db, LINEAR_WORKSPACE));
    const warn = spyOn(console, "warn");
    const paws = await startPaws({
      ...(existing ? {} : { LINEAR_CLIENT_ID: "client", LINEAR_CLIENT_SECRET: "secret" }),
      PAWS_HOME: home,
      PAWS_HOST: "127.0.0.1",
      PAWS_PORT: "0",
      PAWS_PUBLIC_DASHBOARD: "1",
      PAWS_PUBLIC_TLS: "proxy",
      PAWS_PUBLIC_URL: "https://paws.example",
      PATH: process.env.PATH ?? "",
    });
    const warned = warn.mock.calls.flat().join();
    warn.mockRestore();
    closers.push(() => paws.stop());
    expect(warned.includes("set PAWS_SIGN_IN=linear and restart")).toBe(!existing);
    const response = await fetch(`http://127.0.0.1:${paws.server.port}/api/auth/session`, {
      headers: { host: "paws.example" },
    });
    // Why: No Linear credential is in the fixture, so Linear sign-in answers with its setup page.
    if (existing) {
      expect(await response.text()).toContain("Paws needs setup");
      expect(await stored(paws.store)).toEqual(LINEAR);
    } else expect(await response.json()).toMatchObject({ signIn: "github" });
  }, 60_000);
