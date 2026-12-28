import { expect, test } from "bun:test";
import { startPaws } from "../src/index";
import { migratedHome, withHomeStore } from "./helpers";
import { seed } from "./pglite-fixtures";

const githubEnv = (home: string) => ({
  PAWS_HOME: home,
  PAWS_HOST: "127.0.0.1",
  PAWS_PORT: "0",
  PAWS_PUBLIC_DASHBOARD: "1",
  PAWS_PUBLIC_TLS: "proxy",
  PAWS_PUBLIC_URL: "https://paws.example",
  PAWS_SIGN_IN: "github",
  PATH: process.env.PATH ?? "",
});

test("an existing workspace without GitHub sign-in cannot be claimed as an empty Paws", async () => {
  const home = await migratedHome();
  await withHomeStore(home, (db) =>
    seed(db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "old", name: "Existing", linearOrganizationId: "org", createdAt: 1 }),
    ),
  );
  const launch = async () => {
    const paws = await startPaws(githubEnv(home));
    await paws.stop();
  };
  await expect(launch()).rejects.toThrow(
    "This database already has a workspace without GitHub sign-in.",
  );
}, 60_000);
