import { describe, expect, test } from "bun:test";
import {
  createPluginRegistry,
  runVmProviderContract,
  settingNames,
  vmPluginKey,
  vmSettingsOf,
  type VmProviderContractFixture,
  type VmSettingsDescription,
} from "../src/plugins";

type Fixture = VmProviderContractFixture & {
  // Why: A plugin with a setup of its own describes its form there.
  settings?: VmSettingsDescription;
  config?: Record<string, string | number>;
  check(): Promise<{ state: string; facts: { name: string; text: string; level: string }[] }>;
};

export function vmContract(
  provider: string,
  fixture: (error?: "unauthorized" | "quota") => Fixture,
) {
  describe(`VM contract / ${provider}`, () => {
    test("registered settings, secret, capabilities and key facts", async () => {
      const { plugin, settings, config = {}, check } = fixture();
      const registry = createPluginRegistry([{ definition: plugin.definition, config }]);
      expect(registry.resolveInstalled("vm-provider", provider)).toEqual(plugin.definition);
      expect(vmPluginKey(plugin)?.label.trim()).toBeTruthy();
      const fields = settings?.fields ?? settingNames(vmSettingsOf(plugin.definition));
      expect(fields.length).toBeGreaterThan(0);
      const result = await check();
      expect(result.state).toBe("working");
      expect(result.facts.length).toBeGreaterThan(0);
      for (const fact of result.facts) {
        expect(fact.text.trim()).not.toBe("");
        expect(["ok", "warn", "error"]).toContain(fact.level);
      }
    });

    test("the shared provider contract", async () => {
      const checks = await runVmProviderContract(fixture);
      expect(checks.filter(({ ok }) => !ok)).toEqual([]);
      expect(checks).toHaveLength(6);
    });
  });
}
