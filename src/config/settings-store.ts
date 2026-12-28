import type { DeploymentDefaults } from "./env";

export type SettingSections = Record<string, unknown>;

export type SettingsStore = {
  read(): Promise<SettingSections>;
  update(change: (stored: SettingSections) => SettingSections): Promise<void>;
};

export const SETTINGS_SECTIONS = [
  "merge",
  "queue",
  "findings",
  "vm_sizes",
  "issue_vm",
  "brief",
  "time_limits",
  "item_limits",
  "skills",
  "checkout",
  "experimental",
  "linear_session",
] as const;

type SettingsSnapshot = {
  refresh(): Promise<void>;
  release(): void;
};

type Snapshot = {
  store: SettingsStore;
  stored: SettingSections;
  ticket: number;
  defaults?: DeploymentDefaults;
};

const snapshots = new Map<string, Snapshot>();
let tickets = 0;
export async function useSettingsStore(
  home: string,
  store: SettingsStore,
  defaults?: DeploymentDefaults,
): Promise<SettingsSnapshot> {
  const ticket = ++tickets;
  const snapshot: Snapshot = { store, stored: await store.read(), ticket, defaults };
  snapshots.set(home, snapshot);
  return {
    async refresh() {
      const started = ++tickets;
      const stored = await store.read();
      if (started < snapshot.ticket) return;
      snapshot.stored = stored;
      snapshot.ticket = started;
    },
    release() {
      if (snapshots.get(home) === snapshot) snapshots.delete(home);
    },
  };
}

export function tomlSettingSections(text: string): SettingSections {
  return Object.fromEntries(
    Object.entries(Bun.TOML.parse(text) as SettingSections).map(([name, value]) => [
      name.toLowerCase(),
      value,
    ]),
  );
}

export function settingsSectionsOf(text: string): SettingSections {
  return Object.fromEntries(
    Object.entries(tomlSettingSections(text)).filter(([name]) =>
      (SETTINGS_SECTIONS as readonly string[]).includes(name),
    ),
  );
}

export function useMemorySettings(
  home: string,
  text?: string,
  defaults?: DeploymentDefaults,
): { release(): void } {
  let stored = text === undefined ? {} : settingsSectionsOf(text);
  const store: SettingsStore = {
    read: async () => stored,
    update: async (change) => {
      stored = change(stored);
    },
  };
  const snapshot: Snapshot = { store, stored, ticket: ++tickets, defaults };
  snapshots.set(home, snapshot);
  return {
    release() {
      if (snapshots.get(home) === snapshot) snapshots.delete(home);
    },
  };
}

let memoryByDefault = false;

export function useMemorySettingsByDefault(enabled = true): void {
  memoryByDefault = enabled;
}

function snapshotOf(home: string): Snapshot | undefined {
  if (!snapshots.has(home) && memoryByDefault) useMemorySettings(home);
  return snapshots.get(home);
}

export function readSettingsDefaults(home: string): DeploymentDefaults | undefined {
  return snapshotOf(home)?.defaults;
}

export function readSettingSections(home: string): SettingSections {
  return snapshotOf(home)?.stored ?? {};
}

export async function updateSettingSections(
  home: string,
  change: (stored: SettingSections) => SettingSections,
): Promise<void> {
  const snapshot = snapshotOf(home);
  if (snapshot === undefined)
    throw new Error("Settings are not available: the database is not open");
  let saved: SettingSections = {};
  await snapshot.store.update((stored) => (saved = change(stored)));
  snapshot.stored = saved;
  snapshot.ticket = ++tickets;
}

export function knownConfigSection(section: string): boolean {
  return (
    /^(merge|queue|findings|vm_sizes|issue_vm|brief|time_limits|item_limits|skills|experimental|linear_session)$/.test(
      section,
    ) || /^(checkout|skills|brief|time_limits)\./.test(section)
  );
}
