import { z } from "zod";
import { createExeDev, EXE_DEV_ENDPOINT } from "../../packages/plugin-exe-dev/src/client";
import type { ProviderSettings } from "./settings";
import type { Http, RealVm, VmAccount } from "./vm-account";

/* Security: exe.dev puts the tag of a key on every VM that the key makes, and keeps the key away from
 * all others. Its list names no creator, so this tag is what shows that a VM belongs to the tests.
 */
export const EXE_DEV_TAG = "paws-test";
const PREFIX = "paws-iv-";

const whoami = z.object({ email: z.string() });
const list = z.object({
  vms: z.array(
    z.object({
      vm_name: z.string(),
      status: z.string(),
      tags: z.array(z.string()).nullish(),
      created_at: z.iso.datetime({ offset: true }).nullish(),
    }),
  ),
});
const sharing = z.object({
  vm_name: z.string(),
  status: z.string(),
  links: z.array(z.unknown()),
});

/* Why: The test compares Paws with what exe.dev itself says, so these reads share no code with the
 * exe.dev plugin. Only the delete and the commands on a VM use the plugin's own calls.
 */
export function exeDevAccount(
  settings: Extract<ProviderSettings, { PAWS_REAL_VM_PROVIDER: "exe-dev" }>,
  http: Http = (url, init) => fetch(url, init),
): VmAccount {
  const key = settings.PAWS_REAL_EXE_DEV_KEY;
  const plugin = createExeDev({ readToken: () => key, fetch: http });

  async function read(command: string): Promise<unknown> {
    const response = await http(EXE_DEV_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      body: command,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`exe.dev answered ${response.status} to "${command}".`);
    return response.json();
  }

  async function vms(): Promise<RealVm[]> {
    return list.parse(await read("ls")).vms.map((vm) => ({
      id: vm.vm_name,
      name: vm.vm_name,
      createdAt: vm.created_at ?? null,
      asleep: vm.status === "paused",
      ours: vm.vm_name.startsWith(PREFIX) && !!vm.tags?.includes(EXE_DEV_TAG),
    }));
  }

  return {
    title: "exe.dev",
    // Why: exe.dev promises sleep only for a standalone VM, and bills it by the second.
    plugin: { name: "exe-dev", key, values: { exeDevStandalone: true } },
    vmName: (id) => PREFIX + id.toLowerCase(),
    async assertTestAccount() {
      const { email } = whoami.parse(await read("whoami"));
      if (email.toLowerCase() !== settings.PAWS_REAL_EXE_DEV_ACCOUNT.toLowerCase())
        throw new Error(
          "PAWS_REAL_EXE_DEV_KEY belongs to another account than PAWS_REAL_EXE_DEV_ACCOUNT. Nothing was changed.",
        );
      const others = (await vms()).filter(({ ours }) => !ours);
      if (others.length > 0)
        throw new Error(
          `PAWS_REAL_EXE_DEV_KEY also shows VMs that the tests didn't make, such as ${others[0]!.id}. Make a key that is limited to the tag ${EXE_DEV_TAG}. Nothing was changed.`,
        );
    },
    // Why: exe.dev has no free question for what an account may still start. Its refusal says it.
    async assertCanStart() {},
    vms,
    vm: async (id) => (await vms()).find((vm) => vm.id === id) ?? null,
    async inboundClosed(id) {
      const seen = sharing.parse(await read(`share show ${id}`));
      return seen.vm_name === id && seen.status === "private" && seen.links.length === 0;
    },
    async run(id, command) {
      const result = await plugin.execVm(id, command, { timeoutMs: 30_000 });
      if (result.exitCode !== 0)
        throw new Error(`A command on the VM ended with ${result.exitCode}.`);
      return result.stdout;
    },
    async remove(id) {
      await plugin.deleteVm(id);
    },
  };
}
