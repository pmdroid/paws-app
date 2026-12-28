import { isExeDevVm } from "../src/issue-vm";
import { vmContract } from "./vm-provider-contract";
import {
  type createExeDevPackage,
  createExeDevVmPlugin,
} from "../packages/plugin-exe-dev/src/plugin";
import { bundledKeyCheck } from "../src/vm-provider-checks";
import { beforeAll, describe, expect, test } from "bun:test";
import { createPluginRegistry, vmKeyOf } from "../src/plugins";
import { isProvisioningError } from "../src/provisioning";
import { createExeDev } from "../packages/plugin-exe-dev/src/client";
import { createFakeExeDevApi, refusal } from "./fake-exe-dev-api";
import { packagedPlugin } from "./packaged-plugin";

const name = "paws-iv-local-fixture";

type Kind = "bundled" | "package";
let fromPackage: typeof createExeDevPackage;
beforeAll(async () => {
  fromPackage = (await packagedPlugin("exe-dev")).default as typeof createExeDevPackage;
});

function pluginOf(kind: Kind, { fetch }: ReturnType<typeof createFakeExeDevApi>) {
  const readKey = async () => "exe1.synthetic";
  if (kind === "package")
    return fromPackage({ apiVersion: 1, vm: { readKey, vmId: async () => null } }, { fetch });
  return createExeDevVmPlugin(
    createExeDev({ readToken: readKey, fetch }),
    (error) => isProvisioningError(error) && error.code === "missing",
  );
}

function fixture(kind: Kind = "bundled") {
  const api = createFakeExeDevApi();
  const plugin = pluginOf(kind, api);
  return { api, plugin, vm: plugin.adapter };
}

describe.each(["bundled", "package"] as const)("%s", (kind) => {
  test("registers and runs lifecycle calls without Paws", async () => {
    const { api, plugin, vm } = fixture(kind);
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
    expect(await vm.exec(name, "synthetic bootstrap", { timeoutMs: 1000 })).toEqual({
      exitCode: 0,
      stdout: "ready",
      stderr: "",
    });
    expect(api.commands.at(-1)).toBe(`ssh ${name} 'synthetic bootstrap'`);
    expect(await vm.delete(name)).toBe("deleted");
    expect(await vm.delete(name)).toBe("missing");
    expect([...api.keys]).toEqual(["Bearer exe1.synthetic"]);
  });

  test("status does not hide authorization errors or turn them into missing VMs", async () => {
    const { api, vm } = fixture(kind);
    api.answer("ls", () => refusal("bad token", 401));
    await expect(vm.status(name)).rejects.toMatchObject({ code: "unauthorized" });
  });

  test.each(["bundled", "package"] as const)(
    "a lost create response leaves a VM that the %s copy finds by its name",
    async (after) => {
      const { api, vm } = fixture(kind);
      api.loseCreateReply = true;
      const size = { runnerVersion: undefined, onFallback() {}, beforeFallback() {} };
      await expect(vm.createIssueVm(name, {}, "lost-create", size)).rejects.toMatchObject({
        operation: "createVm",
        code: "unknown",
      });
      const restarted = pluginOf(after, api);
      expect(await restarted.adapter.status(name)).toBe("running");
      expect(await restarted.adapter.delete(name)).toBe("deleted");
    },
  );

  test("an error hides the saved token and an answer that is too large is refused", async () => {
    const { api, vm } = fixture(kind);
    api.answer("new", () => refusal("no plan for exe1.synthetic"));
    const refused = await vm.create(name, { cpu: 64 }, "size").catch((error: unknown) => error);
    expect(String(refused)).toContain("no plan for");
    expect(String(refused)).not.toContain("exe1.synthetic");
    api.answer("ls", () => new Response("x".repeat(64 * 1024 + 1)));
    await expect(vm.status(name)).rejects.toMatchObject({ code: "invalid_response" });
  });

  vmContract("exe-dev", (failure) => {
    const { plugin, api } = fixture(kind);
    if (failure === "quota") api.answer("new", () => refusal("over quota", 402));
    if (failure === "unauthorized") api.answer("new", () => refusal("bad token", 401));
    return {
      plugin,
      name,
      check: () => bundledKeyCheck(plugin)(new AbortController().signal),
    };
  });
});

describe("the check that a VM is private", () => {
  const image = { runnerVersion: undefined, onFallback() {}, beforeFallback() {} };
  const show = `share show ${name} --json`;

  test("only the installed copy asks exe.dev; a copy that can't ask relies on its private default", async () => {
    for (const kind of ["package", "bundled"] as const) {
      const { api, plugin, vm } = fixture(kind);
      expect(isExeDevVm(plugin)).toBe(true);
      api.vms.set(name, "running");
      expect(await vm.verifyNetwork(name)).toEqual({ inbound: "closed", outbound: "open" });
      expect(api.commands).toEqual(kind === "package" ? [show] : []);
    }
  });

  test("a private VM passes right after it's created, and people the owner named don't matter", async () => {
    const { api, vm } = fixture("package");
    api.share = {
      status: "private",
      port: 8000,
      users: [{ email: "ada@example.test" }],
      links: [],
      teams: [],
      team_access: true,
    };
    expect(await vm.createIssueVm(name, {}, "key", image)).toEqual({
      vm: { name, id: name },
      image: "no",
    });
    expect(await vm.verifyNetwork(name)).toEqual({ inbound: "closed", outbound: "open" });
    expect(api.commands).toEqual([show, `new --name=${name}`, show]);
  });

  test.each([
    ["a public VM", { status: "public" }, "to the public"],
    ["a share link", { status: "private", links: [{ token: "t" }] }, "has a share link"],
    ["another VM's answer", { status: "private", vm_name: "other" }, "expected shape"],
    ["an unknown status", { status: "Private" }, "expected shape"],
    ["no status", {}, "expected shape"],
    ["no list of links", { status: "private", links: undefined }, "expected shape"],
    ["links in another form", { status: "private", links: {} }, "expected shape"],
    ["an error beside the answer", { status: "private", error: "partial" }, "was refused"],
  ])("%s stops a new VM", async (_what, share, message) => {
    const { api, vm } = fixture("package");
    api.share = share;
    await vm.createIssueVm(name, {}, "key", image);
    const error = await vm.verifyNetwork(name).catch((e: unknown) => e);
    // Invariant: Another operation than createVm, so Paws knows that a VM exists and deletes it.
    expect(error).toMatchObject({ operation: "closeInbound" });
    expect(String(error)).toContain(message);
    expect(await vm.status(name)).toBe("running");
  });

  test.each([
    ["text", () => new Response("private"), "invalid_response"],
    ["nothing", () => new Response(""), "invalid_response"],
    ["a list", () => Response.json([{ vm_name: name, status: "private" }]), "invalid_response"],
    ["too much", () => new Response("x".repeat(64 * 1024 + 1)), "invalid_response"],
    ["a server error", () => refusal("down", 500), "unknown"],
    ["no answer", () => Response.error(), "unknown"],
  ])("%s never passes", async (_what, respond, code) => {
    const { api, vm } = fixture("package");
    api.vms.set(name, "running");
    api.answer("share", respond);
    await expect(vm.verifyNetwork(name)).rejects.toMatchObject({
      operation: "closeInbound",
      code,
    });
  });

  test("a token that may not run the command gets a message that says what to do", async () => {
    const { api, vm } = fixture("package");
    api.vms.set(name, "running");
    api.answer("share", () => refusal("command not allowed", 403));
    const error = await vm.verifyNetwork(name).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "unauthorized", status: 403 });
    expect(String(error)).toContain('must also be allowed to run "share show"');
  });

  test("a token that may not check a VM creates none, and Paws pauses exe.dev", async () => {
    const { api, vm } = fixture("package");
    api.answer("share", () => refusal("command not allowed", 403));
    // Invariant: Paws holds a provider that refuses createVm with this status.
    await expect(vm.createIssueVm(name, {}, "key", image)).rejects.toMatchObject({
      operation: "createVm",
      status: 403,
      detail: null,
    });
    expect(api.commands).toEqual([show]);
  });

  test("the check before a create doesn't stop on other answers and isn't repeated", async () => {
    const { api, vm } = fixture("package");
    api.answer("share", () => refusal(`VM ${name} not found`, 403));
    api.answer("new", () => refusal("image can't be pulled"));
    const withImage = { ...image, runnerVersion: "1.2.3" };
    await vm.createIssueVm(name, {}, "key", withImage);
    expect(api.commands.map((command) => command.split(" ")[0])).toEqual(["share", "new", "new"]);
  });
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
  expect(vmKeyOf(plugin.definition)?.label).toBe("exe.dev API token");
  expect(() =>
    createPluginRegistry([
      {
        definition: plugin.definition,
        config: { exeDevImage: true, exeDevStandalone: true },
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

test("exe.dev owns the installer loop, using host-pinned operations and a bounded clock", async () => {
  const { vm } = fixture();
  let now = 0;
  let starting = 0;
  let reads = 0;
  const reported: string[] = [];
  await vm.bootstrap.install({
    name,
    reporter: {
      async report(event) {
        reported.push(event.stage);
      },
    },
    deadlineAt: 3_000,
    now: () => now,
    wait: async (ms) => {
      now += ms;
    },
    assertCurrent: async () => {},
    begin: async () => {
      starting += 1;
      return "started";
    },
    inspect: async () => (++reads === 1 ? "running" : "succeeded"),
  });
  expect({ starting, reads, now }).toEqual({ starting: 1, reads: 2, now: 2_000 });
  expect(reported).toEqual(["installing_runner", "waiting_for_runner"]);
});

test.each(["expired", "superseded"] as const)(
  "exe.dev does not inspect after a %s install claim",
  async (reason) => {
    const { vm } = fixture();
    let now = 0;
    let started = false;
    let read = false;
    await expect(
      vm.bootstrap.install({
        name,
        deadlineAt: 500,
        now: () => now,
        wait: async (ms) => {
          now += reason === "expired" ? ms : 1;
        },
        assertCurrent: async () => {
          if (started) throw new Error("current claim replaced");
        },
        begin: async () => {
          started = true;
          return "started";
        },
        inspect: async () => {
          read = true;
          return "succeeded";
        },
      }),
    ).rejects.toThrow(reason === "expired" ? "timed out" : "current claim replaced");
    expect(read).toBe(false);
  },
);

test("exe.dev starts a runner in order and stops at the first failure", async () => {
  const { vm } = fixture();
  const steps: string[] = [];
  const operations = {
    stageToken: async () => void steps.push("token"),
    joinTailnet: async () => void steps.push("network"),
    enroll: async () => {
      steps.push("enroll");
      return "runner-1";
    },
    start: async () => void steps.push("start"),
  };
  expect(await vm.bootstrap.start(operations)).toBe("runner-1");
  expect(steps.splice(0)).toEqual(["token", "network", "enroll", "start"]);
  const joinTailnet = async () => {
    throw new Error("not joined");
  };
  await expect(vm.bootstrap.start({ ...operations, joinTailnet })).rejects.toThrow("not joined");
  expect(steps).toEqual(["token"]);
});
