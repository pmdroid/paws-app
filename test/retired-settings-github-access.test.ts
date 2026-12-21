import { expect, test } from "bun:test";
import { configFromSections, SETTINGS_CONVERSION } from "../src/config";

test("a saved [github_access] section still loads and the startup upgrade drops it once", () => {
  for (const access of [
    { agent_read: false, mirrors: true },
    { agent_read: true, mirrors: false },
    { anything: "else" },
  ]) {
    const stored = { github_access: access, queue: { start_timeout_hours: 12 } };
    expect(() => configFromSections(stored)).not.toThrow();
    const upgraded = SETTINGS_CONVERSION.upgrade(stored);
    expect(upgraded).toEqual({ queue: { start_timeout_hours: 12 } });
    expect(SETTINGS_CONVERSION.upgrade(upgraded)).toEqual(upgraded);
  }
});
