import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveSettingsSection } from "./file";
import {
  readSettingSections,
  useMemorySettings,
  useMemorySettingsByDefault,
  useSettingsStore,
  type SettingSections,
} from "./settings-store";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function storedSettings(initial: SettingSections) {
  const home = mkdtempSync(join(tmpdir(), "paws-settings-store-"));
  let stored = initial;
  const settings = await useSettingsStore(home, {
    read: async () => stored,
    update: async (change) => {
      stored = change(stored);
    },
  });
  cleanups.push(() => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, stored: () => stored };
}

test("a settings file in the home is never read or written", async () => {
  const { home, stored } = await storedSettings({ merge: { parallel: 4 } });
  const file = join(home, "settings.toml");
  writeFileSync(file, '[linear]\nteam = "ACME"\n\n[merge]\nparallel = 9\n');
  expect(readSettingSections(home)).toEqual({ merge: { parallel: 4 } });
  await saveSettingsSection(home, "queue", { start_timeout_hours: 12 });
  expect(stored()).toEqual({ merge: { parallel: 4 }, queue: { start_timeout_hours: 12 } });
  expect(readFileSync(file, "utf8")).toBe('[linear]\nteam = "ACME"\n\n[merge]\nparallel = 9\n');
});

test("a save does not create a file", async () => {
  const home = join(tmpdir(), `paws-memory-${crypto.randomUUID()}`);
  const settings = await useSettingsStore(home, {
    read: async () => ({}),
    update: async () => undefined,
  });
  cleanups.push(() => settings.release());
  await saveSettingsSection(home, "queue", { start_timeout_hours: 2 });
  expect(existsSync(home)).toBe(false);
});

test("with no store and no default store, a save rejects and nothing is kept", async () => {
  const home = join(tmpdir(), `paws-memory-${crypto.randomUUID()}`);
  useMemorySettingsByDefault(false);
  try {
    expect(readSettingSections(home)).toEqual({});
    await expect(saveSettingsSection(home, "queue", { start_timeout_hours: 2 })).rejects.toThrow(
      "Settings are not available: the database is not open",
    );
    expect(readSettingSections(home)).toEqual({});
    expect(existsSync(home)).toBe(false);
  } finally {
    useMemorySettingsByDefault();
  }
});

test("a save that fails its section's checks keeps the stored sections", async () => {
  const { home, stored } = await storedSettings({ merge: { parallel: 4 } });
  await expect(saveSettingsSection(home, "merge", { parallel: 9 })).rejects.toThrow(
    "Saved settings merge.parallel must be from 1 to 5",
  );
  expect(stored()).toEqual({ merge: { parallel: 4 } });
  expect(readSettingSections(home)).toEqual({ merge: { parallel: 4 } });
});

test("memory settings need no file on disk and keep a save", async () => {
  const home = join(tmpdir(), `paws-memory-${crypto.randomUUID()}`);
  const settings = useMemorySettings(home, "[merge]\nparallel = 2\n");
  cleanups.push(() => settings.release());
  await saveSettingsSection(home, "queue", { start_timeout_hours: 12 });
  expect(readSettingSections(home)).toEqual({
    merge: { parallel: 2 },
    queue: { start_timeout_hours: 12 },
  });
  expect(existsSync(home)).toBe(false);
});

test("releasing memory settings removes the registration", () => {
  const home = join(tmpdir(), `paws-memory-${crypto.randomUUID()}`);
  const settings = useMemorySettings(home, "[merge]\nparallel = 2\n");
  settings.release();
  expect(readSettingSections(home)).toEqual({});
});

test("memory settings without text start empty", () => {
  const home = join(tmpdir(), `paws-memory-${crypto.randomUUID()}`);
  const settings = useMemorySettings(home);
  cleanups.push(() => settings.release());
  expect(readSettingSections(home)).toEqual({});
});
