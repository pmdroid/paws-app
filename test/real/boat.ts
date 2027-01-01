import { z } from "zod";
import { BOAT_ENDPOINT, createBoat } from "../../packages/plugin-boat/src/plugin";
import type { ProviderSettings } from "./settings";
import type { Http, RealVm, VmAccount } from "./vm-account";

const PAGE = 200;
const MAX_PAGES = 50;

const sandbox = z.object({
  id: z.string().regex(/^bx_[A-Za-z0-9]{1,64}$/),
  name: z.string().nullable(),
  state: z.string(),
  labels: z.record(z.string(), z.string()).nullish(),
  createdAt: z.iso.datetime({ offset: true }).nullable(),
  createdById: z.string().nullable(),
});
const page = z.object({
  sandboxes: z.array(sandbox),
  pageInfo: z.object({ hasMore: z.boolean(), nextCursor: z.string().nullish() }),
});
const limits = z.object({
  canStart: z.boolean(),
  starts: z.record(z.string(), z.union([z.boolean(), z.object({ remaining: z.number() })])),
});
const network = z.object({
  network: z.object({
    inbound: z.string(),
    inboundAllow: z.array(z.unknown()),
    status: z.string().nullish(),
  }),
});

export type BoatVm = z.infer<typeof sandbox>;

/* Why: The test compares Paws with what Boat itself says, so these reads share no code with the
 * Boat plugin. Only the delete uses the plugin's own call.
 */
export function boatAccount(
  settings: Extract<ProviderSettings, { PAWS_REAL_VM_PROVIDER: "boat" }>,
  http: Http = (url, init) => fetch(url, init),
): VmAccount {
  const key = settings.PAWS_REAL_BOAT_KEY;

  async function read(path: string): Promise<unknown> {
    const response = await http(BOAT_ENDPOINT + path, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Boat answered ${response.status} to ${path.split("?")[0]}.`);
    return response.json();
  }

  const seen = ({ id, name, state, labels, createdAt, createdById }: BoatVm): RealVm => ({
    ...{ id, name, createdAt, asleep: state === "archived" },
    ours: labels?.paws === "runner" && createdById === settings.PAWS_REAL_BOAT_ACCOUNT,
  });

  return {
    title: "Boat",
    // Why: A prepared snapshot costs two more VMs, and the run is there to test the plain install.
    plugin: { name: "boat", key, values: { prepareSnapshot: false } },
    vmName: (id) => `paws-${id.toLowerCase()}`,
    async assertTestAccount() {
      const { user } = z.object({ user: z.object({ id: z.string() }) }).parse(await read("/me"));
      if (user.id !== settings.PAWS_REAL_BOAT_ACCOUNT)
        throw new Error(
          "PAWS_REAL_BOAT_KEY belongs to another account than PAWS_REAL_BOAT_ACCOUNT. Nothing was changed.",
        );
    },
    async vm(id) {
      const found = await read(`/sandboxes/${id}`);
      return found === null ? null : seen(z.object({ sandbox }).parse(found).sandbox);
    },
    async vms() {
      const vms: RealVm[] = [];
      let cursor = "";
      for (let count = 0; count < MAX_PAGES; count++) {
        const query = new URLSearchParams({ limit: String(PAGE), label: "paws=runner" });
        if (cursor) query.set("cursor", cursor);
        const { sandboxes, pageInfo } = page.parse(await read(`/sandboxes?${query}`));
        vms.push(...sandboxes.map(seen));
        if (!pageInfo.hasMore) return vms;
        if (!pageInfo.nextCursor || pageInfo.nextCursor === cursor) break;
        cursor = pageInfo.nextCursor;
      }
      throw new Error("Boat's list of VMs did not end, so it may be incomplete.");
    },
    async assertCanStart() {
      const now = limits.parse(await read("/limits"));
      if (!now.canStart) throw new Error("Boat doesn't allow this account to start a VM now.");
      if (now.starts.unlimited === true) return;
      const spent = Object.entries(now.starts).find(
        ([, window]) => typeof window === "object" && window.remaining < 2,
      );
      if (spent) throw new Error(`Boat allows fewer than two more starts this ${spent[0]}.`);
    },
    async inboundClosed(id) {
      const found = await read(`/sandboxes/${id}/network?include=inboundAllow`);
      const policy = network.parse(found).network;
      return policy.inbound === "boat-only" && policy.inboundAllow.length === 0;
    },
    async run(id, command) {
      const result = await plugin(id).execVm("paws-real", command, { timeoutMs: 30_000 });
      if (result.exitCode !== 0)
        throw new Error(`A command on the VM ended with ${result.exitCode}.`);
      return result.stdout;
    },
    async remove(id) {
      await plugin(id).deleteVm("paws-real");
    },
  };

  function plugin(id: string) {
    return createBoat({ readToken: () => key, lookup: () => id, fetch: http });
  }
}
