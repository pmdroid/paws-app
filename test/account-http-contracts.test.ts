import { expect, test } from "bun:test";
import { accountContracts as routes } from "../src/account-management";
import { send } from "../src/http-contract";

const provider = {
  name: "example",
  label: "Example",
  saved: true,
  state: "ready",
  agents: ["Example"],
  key: {
    label: "Personal",
    description: "Pay for work",
    link: { label: "Help", url: "https://example.test" },
  },
};
const account = {
  id: "a",
  agent: "example",
  enabled: true,
  extraUsage: false,
  signingIn: false,
  noticeAccepted: true,
  signIn: { id: "device", label: "Device" },
  email: "name@example.test",
  health: "healthy",
  credential: { refreshedAt: 1, runner: "desk", expiresAt: 10 },
  usage: {
    limits: [{ window: "daily", usedPercent: 60, resetsAt: 10 }],
    observedAt: 1,
    stale: true,
    unavailable: "Offline",
  },
  allowance: { reached: true, resetsAt: 10, recheckAt: 11 },
};
const list = {
  canManage: true,
  admin: true,
  accounts: [account],
  providers: [provider],
  offAgents: ["off"],
  requirements: { example: "either" },
  plugins: [{ id: "example", label: "Example", installed: true, signIn: "device" }],
};
const ok = { ok: true };

for (const [contract, status, body] of [
  [routes.list, 200, list],
  [routes.checkKey, 200, ok],
  [routes.checkWorkspaceKey, 200, ok],
  [routes.create, 201, { id: "a", agent: "example" }],
  [routes.payer, 200, { payer: "workspace", machines: true, keys: [provider] }],
  [routes.payer, 200, { payer: "member" }],
  [routes.setPayer, 200, { payer: "workspace" }],
  [routes.setPayer, 409, { error: "Another admin changed who pays or a key.", changed: true }],
  [routes.extraUsage, 200, ok],
  [routes.enabled, 200, ok],
  [routes.remove, 200, { ...ok, revoked: false }],
  [routes.notice, 200, { ...ok, acceptedBy: "admin", acceptedAt: 1 }],
] as const) {
  test(`${contract.method} ${contract.path} retains the ${status} response with ${Object.keys(body)}`, async () => {
    expect(await send(contract, status, body).json()).toEqual(body);
  });
}

test("account metadata never publishes saved sign-in material", async () => {
  const response = send(routes.list, 200, {
    ...list,
    accounts: [{ ...account, credential: { ...account.credential, files: ["private"] } }],
    providers: [{ ...provider, key: { ...provider.key, value: "private" } }],
  });
  expect(await response.json()).toEqual(list);
});
