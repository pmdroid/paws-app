import { expect, test } from "bun:test";
import { startPaws } from "../src/index";
import { tempHome } from "./helpers";

const publicDashboard = {
  PAWS_HOST: "127.0.0.1",
  PAWS_PORT: "0",
  PAWS_PUBLIC_DASHBOARD: "1",
  PAWS_PUBLIC_TLS: "proxy",
  PAWS_PUBLIC_URL: "https://paws.example",
  PATH: process.env.PATH ?? "",
};

for (const setting of ["linear", "other"])
  test(`startup refuses PAWS_SIGN_IN=${setting}`, async () => {
    await expect(
      startPaws({ ...publicDashboard, PAWS_HOME: tempHome(), PAWS_SIGN_IN: setting }),
    ).rejects.toThrow('PAWS_SIGN_IN must be "github" or "local".');
  });

test("an unset PAWS_SIGN_IN defaults to GitHub even when Linear credentials are present", async () => {
  const paws = await startPaws({
    ...publicDashboard,
    PAWS_HOME: tempHome(),
    LINEAR_CLIENT_ID: "client",
    LINEAR_CLIENT_SECRET: "secret",
  });
  try {
    await paws.ready;
    const send = (path: string) =>
      paws.server.fetch(new Request(new URL(path, publicDashboard.PAWS_PUBLIC_URL).href));
    const session = await send("/api/auth/session");
    expect(session.status).toBe(401);
    expect(await session.json()).toMatchObject({ signIn: "github" });
    for (const path of ["/auth/linear", "/auth/linear/callback"])
      expect((await send(path)).status).toBe(404);
  } finally {
    await paws.stop();
  }
}, 60_000);
