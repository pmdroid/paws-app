export type VmCapacity = Readonly<{ cpu: number; memoryGb: number; diskGb: number }>;
export type VmRate = Readonly<{ hourlyUsd: number; stoppedHourlyUsd: number }>;
export type VmSize = VmCapacity &
  Readonly<{ hourlyUsd: number | null; stoppedHourlyUsd: number | null }>;
export interface VmCatalogue {
  pricesCheckedOn: string | null;
  billedWhile: "awake" | "exists";
  limits?: readonly VmCapacity[];
  sizes(): readonly VmSize[];
  smallest(wanted: Partial<VmCapacity>): VmSize | null;
  price(size: VmCapacity): VmRate | null;
}

export type VmLifecyclePolicy = Readonly<{
  namePrefix?: string;
  recheckWake?: boolean;
  reuseSleeping?: boolean;
}>;

export type VmProviderCatalogue = VmLifecyclePolicy &
  Readonly<{
    id: string;
    label: string;
    allocationLedger?: true;
    catalogue: VmCatalogue;
  }>;
