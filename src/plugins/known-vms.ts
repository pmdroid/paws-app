type KnownVm = Readonly<{
  id: string;
  label: string;
  namePrefix: string;
  /* Why: Its key is one of Paws' own VM keys. */
  member?: true;
  /* Why: It keeps its own settings and key for the whole installation, so its plugin gets access to those. */
  ownSettings?: true;
  keyName?: string;
  keyLabel: string;
  bareSnapshotScope?: true;
  deletedOnStop?: string;
  /* Why: Its servers cost money while they exist, so Paws books each one from creation to deletion. */
  allocationLedger?: true;
}>;

/* Security: The names that saved keys, settings, snapshots and VMs of Paws' own providers already use. They stay when a provider's plugin isn't installed, or Paws loses track of them. New providers need no entry. */
export const KNOWN_VMS = [
  {
    id: "exe-dev",
    label: "exe.dev",
    namePrefix: "paws-iv-",
    member: true,
    keyName: "exeDev",
    keyLabel: "exe.dev API token",
  },
  {
    id: "boat",
    label: "Boat",
    namePrefix: "paws-",
    member: true,
    keyLabel: "Boat API token",
    bareSnapshotScope: true,
    deletedOnStop: "Turn zero data retention off for the boat account, then try again.",
  },
  {
    id: "hetzner",
    label: "Hetzner Cloud",
    namePrefix: "paws-",
    keyLabel: "Hetzner Cloud API token",
    ownSettings: true,
    allocationLedger: true,
  },
] as const satisfies readonly KnownVm[];

export function knownVm(id: string | null | undefined): KnownVm | undefined {
  return KNOWN_VMS.find((vm) => vm.id === id);
}
