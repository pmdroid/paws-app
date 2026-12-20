import { expect, test } from "bun:test";
import { createExeDevVmPlugin, createPluginRegistry } from "../src/plugins";
import {
  createExeDev,
  createFakeExeDev,
  isProvisioningError,
  ProvisioningError,
} from "../src/provisioning";

const name = "paws-iv-local-fixture";

function fixture() {
  const client = createFakeExeDev();
  const plugin = createExeDevVmPlugin(
    client,
    (error) => isProvisioningError(error) && error.code === "missing",
  );
  return { client, plugin, vm: plugin.adapter };
}

test("the standalone exe.dev provider registers and runs lifecycle calls without Paws", async () => {
  const { client, plugin, vm } = fixture();
  const registry = createPluginRegistry([{ definition: plugin.definition, config: {} }]);
  expect(registry.resolveInstalled("vm-provider", "exe-dev")).toEqual(plugin.definition);
  expect(plugin.capabilities).toEqual({ sleep: true, exec: true, snapshot: false });
  expect(await vm.status(name)).toBe("missing");
  expect(await vm.create(name, { cpu: 2, memoryGb: 4 }, "create-local-1")).toEqual({
    name,
    id: name,
  });
  expect(await vm.status(name)).toBe("running");
  await vm.sleep(name);
  expect(await vm.status(name)).toBe("paused");
  await vm.wake(name);
  expect(await vm.status(name)).toBe("running");
  client.scriptExec(name, "synthetic bootstrap", { exitCode: 0, stdout: "ready", stderr: "" });
  expect(await vm.exec(name, "synthetic bootstrap", { timeoutMs: 1000 })).toEqual({
    exitCode: 0,
    stdout: "ready",
    stderr: "",
  });
  expect(await vm.delete(name)).toBe("deleted");
  expect(await vm.delete(name)).toBe("missing");
});

test("status does not hide authorization errors or turn them into missing VMs", async () => {
  const { client, vm } = fixture();
  client.fail("getVm", "unauthorized");
  await expect(vm.status(name)).rejects.toMatchObject({ code: "unauthorized" });
});

test("a new adapter can find the same provider VM after a lost create response", async () => {
  const { client, vm } = fixture();
  const create = client.createVm.bind(client);
  client.createVm = async (...args) => {
    await create(...args);
    throw new ProvisioningError("createVm", "timeout", "fixture lost the response");
  };
  await expect(vm.create(name, {}, "lost-create")).rejects.toMatchObject({ code: "timeout" });
  const restarted = createExeDevVmPlugin(
    client,
    (error) => isProvisioningError(error) && error.code === "missing",
  );
  expect(await restarted.adapter.status(name)).toBe("running");
  expect(await restarted.adapter.delete(name)).toBe("deleted");
});

test("the adapter uses the existing exe.dev HTTP client without making a network call", async () => {
  const commands: string[] = [];
  const client = createExeDev({
    readToken: () => "exe1.synthetic",
    fetch: async (_url, init) => {
      const command = String(init.body);
      commands.push(command);
      if (command === `ls ${name}`) return Response.json({ vms: [] });
      return Response.json({
        vm_name: name,
        ssh_dest: `${name}.example.test`,
        https_url: `https://${name}.example.test`,
      });
    },
  });
  const { adapter } = createExeDevVmPlugin(
    client,
    (error) => isProvisioningError(error) && error.code === "missing",
  );
  expect(await adapter.status(name)).toBe("missing");
  expect(await adapter.create(name, { cpu: 2, image: "ubuntu:24.04" }, "local-2")).toEqual({
    id: name,
    name,
  });
  await expect(
    adapter.create(
      name,
      { standalone: true, runnerImage: "ghcr.io/pmdroid/paws-runner-vm:0.1.133" },
      "local-3",
    ),
  ).resolves.toEqual({ id: name, name });
  expect(commands).toEqual([
    `ls ${name}`,
    `new --name=${name} --cpu=2 --image=ubuntu:24.04`,
    `new --name=${name} --image=ghcr.io/pmdroid/paws-runner-vm:0.1.133 --standalone`,
  ]);
});

test("exe.dev settings accept booleans, not inline API tokens", () => {
  const { plugin } = fixture();
  expect(plugin.secret.name).toBe("exe-dev");
  expect(() =>
    createPluginRegistry([
      {
        definition: plugin.definition,
        config: { exe_dev_image: true, exe_dev_standalone: true },
      },
    ]),
  ).not.toThrow();
  expect(() =>
    createPluginRegistry([
      {
        definition: plugin.definition,
        config: { token: "fixture-only" },
      },
    ]),
  ).toThrow("invalid startup config");
});
