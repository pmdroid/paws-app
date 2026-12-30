type KnownVm = Readonly<{
  id: string;
  namePrefix: string;
  /* Why: Its servers cost money while they exist, so Paws books each one from creation to deletion. */
  allocationLedger?: true;
}>;

/* Security: What Paws needs to find, book and delete the VMs of its own providers while their plugin isn't installed. New providers need no entry. */
export const KNOWN_VMS = [
  { id: "exe-dev", namePrefix: "paws-iv-" },
  { id: "boat", namePrefix: "paws-" },
  { id: "hetzner", namePrefix: "paws-", allocationLedger: true },
] as const satisfies readonly KnownVm[];

export function knownVm(id: string | null | undefined): KnownVm | undefined {
  return KNOWN_VMS.find((vm) => vm.id === id);
}
