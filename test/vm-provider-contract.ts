import { describe, expect, test } from "bun:test";
import { createPluginRegistry } from "../src/plugins";
import type {
  VmProviderPlugin,
  VmSettingsDescription,
  VmCreateSpec,
  VmLifecycleReporter,
} from "../src/plugins/api";

type Provider = Omit<VmProviderPlugin, "catalogue">;
type Fixture = {
  plugin: Provider;
  name: string;
  settings: VmSettingsDescription;
  config?: Record<string, string | number>;
  spec?: VmCreateSpec;
  quotaStatus?: 402 | 403;
  remember?(id: string): void;
  check(): Promise<{ state: string; facts: { name: string; text: string; level: string }[] }>;
};

export function checkCapabilities({
  definition,
  capabilities,
  adapter,
  runnerBootstrap,
}: Provider) {
  function requireMethod(method: keyof typeof adapter) {
    if (typeof adapter[method] !== "function")
      throw new Error(`${definition.name} lacks ${method}() for its declared capabilities`);
  }
  if (capabilities.sleep) {
    requireMethod("sleep");
    requireMethod("wake");
  }
  if (capabilities.exec || runnerBootstrap?.kind === "remote-exec") requireMethod("exec");
  if ("closeInbound" in capabilities && capabilities.closeInbound) requireMethod("closeInbound");
  if (capabilities.snapshot) expect(definition.configSchema).toHaveProperty("properties.snapshot");
}

export function vmContract(
  provider: string,
  fixture: (error?: "unauthorized" | "quota") => Fixture,
) {
  describe(`VM contract / ${provider}`, () => {
    test("registered settings, secret, capabilities and key facts", async () => {
      const { plugin, settings, config = {}, check } = fixture();
      const registry = createPluginRegistry([{ definition: plugin.definition, config }]);
      expect(registry.resolveInstalled("vm-provider", provider)).toEqual(plugin.definition);
      expect(plugin.secret.name).toBe(provider);
      expect(plugin.secret.label.trim()).not.toBe("");
      expect(settings.fields.length).toBeGreaterThan(0);
      checkCapabilities(plugin);
      const result = await check();
      expect(result.state).toBe("working");
      expect(result.facts.length).toBeGreaterThan(0);
      for (const fact of result.facts) {
        expect(fact.text.trim()).not.toBe("");
        expect(["ok", "warn", "error"]).toContain(fact.level);
      }
    });

    test("status, bootstrap, power and repeated deletion", async () => {
      const { plugin, name, spec = {}, remember } = fixture();
      const { adapter, runnerBootstrap: boot } = plugin;
      const stages: string[] = [];
      const reporter: VmLifecycleReporter = {
        async report(event) {
          stages.push(event.stage);
        },
      };
      expect(await adapter.status(name)).toBe("missing");
      const ref = await adapter.create(name, spec, "stable-create", reporter);
      expect(ref.name).toBe(name);
      remember?.(ref.id);
      expect(await adapter.status(name)).toBe("running");
      if (!boot) throw new Error("Missing bootstrap plan");
      if (boot.kind === "remote-exec") {
        const context = {
          name,
          reporter,
          deadlineAt: 10,
          now: () => 0,
          async wait() {
            throw new Error("Unexpected retry");
          },
          async assertCurrent() {},
          async begin() {
            return "succeeded" as const;
          },
          async inspect() {
            return "succeeded" as const;
          },
        };
        await boot.install(context);
        await expect(boot.install({ ...context, deadlineAt: 0 })).rejects.toThrow();
      } else {
        expect(boot.plan().startPoweredOff).toBe(true);
        expect(spec.startupData).toMatch(/^(#!|#cloud-config)/);
      }
      if (plugin.capabilities.sleep) {
        await adapter.sleep!(name, reporter);
        expect(["paused", "stopped"]).toContain(await adapter.status(name));
        await adapter.wake!(name, reporter);
        expect(await adapter.status(name)).toBe("running");
      }
      expect(await adapter.delete(name, reporter)).toBe("deleted");
      expect(await adapter.status(name)).toBe("missing");
      expect(await adapter.delete(name)).toBe("missing");
      for (const stage of stages) expect(["ready", "asleep", "removed"]).not.toContain(stage);
    });

    test("reconcile by stable name before and after a lost create reply", async () => {
      const {
        plugin: { adapter },
        name,
        spec = {},
        remember,
      } = fixture();
      const release = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      const reply = adapter.create(name, spec, "stable-create").then(async (ref) => {
        remember?.(ref.id);
        committed.resolve();
        await release.promise;
        throw new Error("lost reply");
      }, committed.reject);
      await committed.promise;
      try {
        expect(await adapter.status(name)).toBe("running");
      } finally {
        release.resolve();
      }
      await expect(reply).rejects.toThrow("lost reply");
      expect(await adapter.status(name)).toBe("running");
    });

    for (const failure of ["unauthorized", "quota"] as const) {
      test(`create classifies ${failure}`, async () => {
        const {
          plugin: { adapter },
          name,
          spec = {},
          quotaStatus = 402,
        } = fixture(failure);
        const reply = adapter.create(name, spec, "stable-create");
        await expect(reply).rejects.toMatchObject(
          failure === "unauthorized"
            ? { status: 401, code: "unauthorized" }
            : { status: quotaStatus },
        );
        expect(await adapter.status(name)).toBe("missing");
      });
    }
  });
}
