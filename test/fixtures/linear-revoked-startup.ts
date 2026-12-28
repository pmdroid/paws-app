import assert from "node:assert/strict";
import "../linear-engine";
import "../quiet-journal";
import { storeHomeLinearToken, withHomeStore } from "../helpers";
import { recordLinearInstallation, revokeLinearInstallation } from "../../src/db";
import { startPaws } from "../../src/index";

const home = process.argv[2]!;
const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
await withHomeStore(home, async (store) => {
  await recordLinearInstallation(store, {
    ...scope,
    sessionId: "session",
    teamId: "team",
    observedAtMs: 1,
  });
  await revokeLinearInstallation(store, { ...scope, eventKey: "revoked", createdAtMs: 2 });
});
await storeHomeLinearToken(home, {
  accessToken: "fake-access",
  refreshToken: "fake-refresh",
  expiresAtMs: 0,
  scope: "read,write",
  actor: "app",
});
let requests = 0;
globalThis.fetch = Object.assign(
  async () => {
    requests++;
    throw new Error("Offline request must not run");
  },
  { preconnect: () => undefined },
);
await assert.rejects(
  startPaws({
    PAWS_HOME: home,
    PAWS_PORT: "0",
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PUBLIC_TLS: "proxy",
    PAWS_PUBLIC_URL: "https://paws.example",
  }),
  /This database already has a workspace without GitHub sign-in/,
);
console.log(JSON.stringify({ requests }));
