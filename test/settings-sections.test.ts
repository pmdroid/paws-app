import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  loadSettings,
  parseConfigToml,
  SETTINGS_SECTIONS,
  useSettingsStore,
  writeFindingsGroupingTime,
} from "../src/config";
import { updateSettingSectionsSteps, type Db } from "../src/db";
import { handleTimeLimitSettingsRequest } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings, seedSettings, readConfigText } from "./saved-settings";

const STORED = `[merge]
order = "ci-green"
parallel = 2

[queue]
start_timeout_hours = 12

[findings]
grouping_time = "07:30"

[vm_sizes]
off_providers = ["boat"]

[issue_vm]
per_member = 2

[brief]
template = "Summarise the issue.\\nKeep it short.\\n"

[time_limits]
implementation_minutes = 45

[item_limits]
turns = 20

[skills.projects."acme/app"]
root = ".agents/skills"

[checkout.projects."acme/app"]
exclude = ["node_modules"]

[experimental]
pr_label_tool = true
linked_pull_requests = false

[linear_session]
detail = "quiet"
`;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function database(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  return db;
}

async function rows(db: Db) {
  const stored = await db.run((q) => q.all(q.orm.select().from(q.t.setting)));
  return Object.fromEntries(stored.map((row) => [row.key, row]));
}

async function open(db: Db) {
  const home = tempHome();
  const configPath = home;
  const settings = await useSettingsStore(configPath, sectionSettings(db));
  cleanups.push(() => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  return configPath;
}

test("saving through a settings route writes only its section row", async () => {
  const db = await database();
  await seedSettings(db, STORED);
  const before = await rows(db);
  const configPath = await open(db);
  const response = await handleTimeLimitSettingsRequest(
    new Request("http://127.0.0.1:8787/api/settings/time-limits", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      body: JSON.stringify({
        default: { implementationMinutes: 30 },
      }),
    }),
    { home: configPath, csrfToken: "csrf", role: "admin", audit: async () => {} },
  );
  expect(response?.status).toBe(200);
  const after = await rows(db);
  const changed = Object.keys(after).filter(
    (key) => JSON.stringify(after[key]) !== JSON.stringify(before[key]),
  );
  expect(changed).toEqual(["settings.time_limits"]);
  expect(loadSettings(configPath).timeLimits?.implementationMinutes).toBe(30);
});

test("a string with a DEL character reads back after a save", async () => {
  const db = await database();
  await db.transaction((q) =>
    updateSettingSectionsSteps(q, SETTINGS_SECTIONS, (stored) => ({
      ...stored,
      brief: { template: "Keep\u007f short." },
    })),
  );
  const reopened = await open(db);
  expect(readConfigText(reopened)).toContain("\\u007f");
  expect(parseConfigToml(readConfigText(reopened)).briefTemplate).toBe("Keep\u007f short.");
  await writeFindingsGroupingTime(reopened, "08:00");
  expect(loadSettings(reopened).findingsGroupingTime).toBe("08:00");
  expect(JSON.parse((await rows(db))["settings.brief"]!.value)).toEqual({
    template: "Keep\u007f short.",
  });
});
