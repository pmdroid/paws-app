import { settings } from "../packages/plugin-opentelemetry/src/settings";
import type { MonitoringSettings } from "../src/plugins";

type Patch = {
  [Key in keyof MonitoringSettings]?: MonitoringSettings[Key] extends object
    ? Partial<MonitoringSettings[Key]>
    : MonitoringSettings[Key];
};

export const MONITORING_DEFAULTS = settings.defaults as unknown as MonitoringSettings;

/* Why: The plugin's own defaults with sending on, and only what a test changes. */
export function monitoringSettings(patch: Patch = {}): MonitoringSettings {
  const on = { ...MONITORING_DEFAULTS, enabled: true, endpoint: "https://otel.example.com" };
  const changed = Object.entries(patch).map(([key, value]) => [
    key,
    typeof value === "object" ? { ...(on[key as keyof typeof on] as object), ...value } : value,
  ]);
  return { ...on, ...Object.fromEntries(changed) };
}
