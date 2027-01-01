import { boatAccount } from "./boat";
import { exeDevAccount } from "./exe-dev";
import type { ProviderSettings } from "./settings";

export type Http = (url: string, init: RequestInit) => Promise<Response>;

export type RealVm = {
  id: string;
  name: string | null;
  createdAt: string | null;
  asleep: boolean;
  /* Security: The provider itself shows that the tests made this VM. Nothing else is ever deleted as
   * a leftover.
   */
  ours: boolean;
};

/* Why: What a run asks the VM provider itself, because Paws' own answers are what the run tests. */
export type VmAccount = {
  title: string;
  /* Why: What Paws needs to use the provider: its plugin, the key and the plugin's own settings. */
  plugin: { name: "boat" | "exe-dev"; key: string; values: Record<string, boolean> };
  vmName(id: string): string;
  /* Security: A mistaken key could belong to an account with real work in it. Every command calls
   * this before its first write.
   */
  assertTestAccount(): Promise<void>;
  assertCanStart(): Promise<void>;
  vm(id: string): Promise<RealVm | null>;
  vms(): Promise<RealVm[]>;
  inboundClosed(id: string): Promise<boolean>;
  run(id: string, command: string): Promise<string>;
  remove(id: string): Promise<void>;
};

export const vmAccount = (settings: ProviderSettings, http?: Http): VmAccount =>
  settings.PAWS_REAL_VM_PROVIDER === "boat"
    ? boatAccount(settings, http)
    : exeDevAccount(settings, http);
