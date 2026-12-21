import { expect, test } from "bun:test";
import { configFromSections, SETTINGS_CONVERSION } from "../src/config";

test("a saved [planning] section still loads and the startup upgrade drops it once", () => {
  const stored = { planning: { enabled: true }, queue: { start_timeout_hours: 12 } };
  expect(() => configFromSections(stored)).not.toThrow();
  const upgraded = SETTINGS_CONVERSION.upgrade(stored);
  expect(upgraded).toEqual({ queue: { start_timeout_hours: 12 } });
  expect(SETTINGS_CONVERSION.upgrade(upgraded)).toEqual(upgraded);
});
