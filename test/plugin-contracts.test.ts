import { test, expect } from "bun:test";
import { send, type RouteContract } from "../src/http-contract";
import { pluginContracts as plugins } from "../src/settings";
import { packageContracts as packages } from "../src/plugin-packages";
const identity = { id: "demo", label: "Demo", package: "@demo/provider" };
const providers = [{ ...identity, installed: true, source: "clone" }];
const moved = [{ ...identity, providers, source: "npm", version: "1", kind: "agent-provider" }];
const installed = { package: "@demo/agent", version: "1" };
const agent = { ...installed, id: "bot", label: "Bot", kind: "agent", needs: ["demo"] };
const preview = { ...agent, providers };
const state = {
  source: "clone",
  state: "running",
  installedAt: 1,
  sha256: "0123456789abcdef".repeat(4),
  rebuildable: true,
  problem: null,
};
const listing = {
  available: moved,
  moved,
  plugins: [{ ...agent, ...state }],
  canInstall: true,
  pluginsOff: false,
  needsRestart: false,
};
const status = { state: "working", facts: [{ name: "Site", text: "[redacted]" }] };
const saved = { saved: true };
const values = { ...saved, revision: 2, values: { color: "red" }, note: "Check", checkAgain: true };
const cases: [RouteContract, unknown, number?][] = [
  [packages.list, listing],
  [packages.install, { preview }],
  [packages.install, { installed, unchanged: true }],
  [packages.provider, saved],
  [packages.remove, { removed: true, stops: "at_restart" }],
  [plugins.save, { ...saved, revision: 2 }],
  [plugins.save, { status: 200, off: ["demo"], revision: 2 }],
  [plugins.save, { status: 409, error: "Settings changed." }, 409],
  [plugins.bind, status],
  [plugins.bind, saved],
  [plugins.remove, saved],
  [plugins.actions, { result: { ...status, kind: "status" } }],
  [plugins.values, values],
];
for (const [i, [route, body, code = 200]] of cases.entries()) {
  test(`${route.method} ${route.path} response ${i}`, async () => {
    const response = send(route, code, body);
    expect(response.status).toBe(code);
    expect(await response.json()).toEqual(body);
  });
}
