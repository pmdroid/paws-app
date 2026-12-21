import type { SettingsPage } from "./settings-pages";

const loads = new Map<SettingsPage, (() => void)[]>();
const visits = new Map<SettingsPage, ((shown: boolean) => void)[]>();
let shown: SettingsPage | null = null;

export function loadWhenShown(page: SettingsPage, load: () => void): void {
  if (page === shown) return load();
  loads.set(page, [...(loads.get(page) ?? []), load]);
}

/** Calls `visit` each time a reader opens or leaves the page, for parts that outlive the visit. */
export function onSettingsVisit(page: SettingsPage, visit: (shown: boolean) => void): void {
  visits.set(page, [...(visits.get(page) ?? []), visit]);
  if (page === shown) visit(true);
}

export function settingsPageShown(page: SettingsPage | null): void {
  const left = shown;
  shown = page;
  if (left !== page) for (const visit of (left && visits.get(left)) || []) visit(false);
  if (page === null) return;
  if (left !== page) for (const visit of visits.get(page) ?? []) visit(true);
  const pending = loads.get(page) ?? [];
  loads.delete(page);
  for (const load of pending) load();
}

export function clearSettingsLoads(): void {
  settingsPageShown(null);
  loads.clear();
  visits.clear();
}
