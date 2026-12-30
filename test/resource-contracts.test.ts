import { expect, test } from "bun:test";
import { send } from "../src/http-contract";
import { resourceContracts as routes } from "../src/settings";

const storage = {
  kind: "local",
  source: "default",
  bucket: null,
  endpoint: null,
  region: null,
  accessKeyId: null,
  hasSecretAccessKey: false,
  hasSessionToken: false,
  sources: { bucket: { source: "environment", variable: "BUCKET" } },
  closeoutLogRetentionDays: 5,
  restartRequired: true,
};
const home = {
  mount: "/",
  type: "tmpfs",
  freeBytes: 2,
  totalBytes: 4,
  inodesTotal: 4,
  inodesFree: 1,
  memory: true,
};
const usage = {
  scanning: false,
  live: { home, tmp: null, checkedAt: 1 },
  snapshots: [],
  runners: [],
};
const minutes = { implementationMinutes: 60 };
const time = { configured: true, default: minutes, unset: minutes };
const effective = { turns: 2, spendUsd: 20 };
const items = { saved: effective, effective };
const accounts = { requirements: {}, suggested: [], members: [] };
const settings = { network: "direct", direct: { private: [], preview_host: null } };
const network = {
  active: "direct",
  choices: ["direct"],
  next: { network: "direct", reason: "An admin chose Direct." },
  automatic: "direct",
  settings,
  check: { ok: true, detail: "ok" },
  setup: null,
  reach: null,
  preview: null,
};
const status = { set: true, off: false, check: null };
const plugin = {
  id: "vm",
  label: "VM",
  canPlace: true,
  note: "ready",
  installed: true,
  managed: true,
  status,
};
const providers = { plugins: [plugin], network };
const samples = {
  pullReady: { defaults: { mode: "green_and_quiet", minutes: 10 }, personal: null },
  savePullReady: { defaults: { mode: "green_and_quiet", minutes: 10 }, personal: null },
  storage,
  saveStorage: storage,
  check: { ok: false, error: "Cannot connect" },
  usage,
  refresh: { started: true },
  time,
  saveTime: time,
  items,
  saveItems: items,
  accounts,
  saveAccounts: accounts,
  providers,
  saveProviders: providers,
};
for (const key of Object.keys(routes) as (keyof typeof routes)[]) {
  const op = routes[key];
  test(op.method + " " + op.path, async () => {
    const body = samples[key];
    expect(await send(op, key === "refresh" ? 202 : 200, body).json()).toEqual(body);
  });
}
