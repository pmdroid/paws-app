import { ProvisioningError } from "../src/provisioning";
import { createFakeIssueVmDriver } from "../src/issue-vm";
import { createPluginRegistry } from "../src/plugins";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type VmAdapter,
  type VmRunnerBootstrap,
} from "../src/plugins/api";
import type { VmProviderCheckResult } from "../src/vm-provider-checks";

export function fakeVmProvider(state: VmProviderCheckResult["state"] = "working") {
  const driver = createFakeIssueVmDriver();
  const call = { generation: 1, signal: new AbortController().signal };
  const definition = definePlugin({
    kind: "vm-provider",
    name: "fake",
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: "1.0.0",
    needs: [],
    configSchema: { type: "object", additionalProperties: false },
    vm: {
      label: "Fake",
      secret: { name: "fake", label: "Test key" },
      settings: {
        scope: "installation",
        restartRequired: false,
        fields: [{ id: "test", type: "boolean", label: "Test VM" }],
      },
    },
  });
  const registry = createPluginRegistry([{ definition, config: {} }]);
  const adapter: VmAdapter = {
    async create(name) {
      await driver.create(name, call);
      return { id: name, name };
    },
    async status(name) {
      const found = await driver.reconcile(name, call);
      return found === "awake" ? "running" : found === "asleep" ? "stopped" : "missing";
    },
    async delete(name) {
      const existed = driver.vms.has(name);
      await driver.delete(name, call);
      return existed ? "deleted" : "missing";
    },
    sleep: (name) => driver.sleep(name, call),
    wake: (name) => driver.wake(name, call),
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const runnerBootstrap: VmRunnerBootstrap = {
    kind: "remote-exec",
    async install(context) {
      if (context.now() >= context.deadlineAt) throw new Error("Install timed out");
      await context.assertCurrent();
      if ((await context.begin()) !== "succeeded") throw new Error("Install failed");
    },
  };
  const plugin = {
    definition,
    adapter,
    secret: definition.vm.secret,
    capabilities: { exec: true, snapshot: false, sleep: true },
    runnerBootstrap,
  };
  const installed = registry.resolveInstalled("vm-provider", "fake");
  if (installed?.name !== definition.name) throw new Error("Fake provider is not installed");
  return {
    driver,
    plugin,
    name: "paws-fake",
    async check(): Promise<VmProviderCheckResult> {
      return {
        state,
        message: `Test key is ${state}`,
        facts: [
          {
            name: "key",
            text: state,
            level: state === "working" ? "ok" : state === "limited" ? "warn" : "error",
          },
        ],
      };
    },
    rejectNext(code: "unauthorized" | "quota") {
      driver.aroundNext("create", async () => {
        throw new ProvisioningError(
          "createVm",
          code === "quota" ? "unknown" : code,
          "Test create refused",
          code === "quota" ? 402 : 401,
        );
      });
    },
  };
}
