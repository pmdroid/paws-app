import type { VmProviderCatalogue, VmCapacity, VmSize, VmCatalogue } from "../core";
import { vmProviders } from "../config";
import type { VmProviderPlugin } from "../plugins";
import { RUNNER_TEST_RESERVE, type TestCapacity, type IssueVm, type IssueVmSpec } from "../db";
import { APT_DPKG_OPTIONS } from "../provisioning";
import { resolveRepositoryVmSettings, type RepositoryVm } from "../repository-config";

export const DEFAULT_ISSUE_VM: IssueVmSpec = { vcpus: 4, memoryGb: 8, diskGb: null, packages: [] };

type Size = { vcpus: number; memoryGb: number; diskGb: number };
// Why: A provider that cannot report its price or sizes must not stop all placement.
function readCatalogue<T>(read: () => T) {
  try {
    return read();
  } catch {
    return null;
  }
}

export function supportsVmBilling(billing: VmProviderPlugin["billing"]) {
  return (
    !!billing &&
    typeof billing.installationId === "string" &&
    /^[a-zA-Z0-9._-]{1,128}$/.test(billing.installationId) &&
    typeof billing.listOwned === "function" &&
    typeof billing.deleteOwned === "function"
  );
}

export function buildIssueVmProviders(
  installed: readonly VmProviderPlugin[],
  setupVms: readonly Pick<VmProviderPlugin, "definition" | "catalogue">[] = [],
): readonly VmProviderCatalogue[] {
  const providers = new Map<string, VmProviderCatalogue>(vmProviders().map((p) => [p.id, p]));
  // Why: A provider that keeps its own settings has its size in those, not in the catalogue that ships.
  for (const { definition, catalogue } of setupVms) {
    const shipped = providers.get(definition.name);
    if (shipped)
      providers.set(shipped.id, {
        ...shipped,
        catalogue: {
          ...shipped.catalogue,
          sizes: () => readCatalogue(() => catalogue.sizes()) ?? [],
        },
      });
  }
  for (const {
    definition,
    catalogue,
    adapter,
    capabilities,
    runnerBootstrap,
    billing,
  } of installed) {
    const id = definition.name;
    if (!providers.has(id))
      providers.set(id, {
        id,
        label: definition.vm?.label ?? id,
        catalogue: {
          billedWhile: catalogue.billedWhile,
          pricesCheckedOn: catalogue.pricesCheckedOn,
          limits: catalogue.limits,
          sizes: () => readCatalogue(() => catalogue.sizes()) ?? [],
          price: (size) => readCatalogue(() => catalogue.price(size)),
          smallest: (spec) => readCatalogue(() => catalogue.smallest(spec)),
        },
        ...(catalogue.billedWhile === "exists" && supportsVmBilling(billing)
          ? { allocationLedger: true }
          : {}),
        verifiesInbound: typeof adapter.verifyInbound === "function",
        firstBoot: runnerBootstrap?.kind === "first-boot",
        reuseSleeping:
          catalogue.billedWhile === "awake" &&
          runnerBootstrap?.kind === "remote-exec" &&
          capabilities.sleep &&
          definition.vm?.reuseSleeping !== false,
        namePrefix: definition.vm?.namePrefix,
      });
  }
  return [...providers.values()];
}

type DisplaySize = Size & { hourlyUsd: number | null; stoppedHourlyUsd: number | null };

const capacityOf = ({ cpu: vcpus, memoryGb, diskGb }: VmCapacity) => ({ vcpus, memoryGb, diskGb });

/* Why: A provider that lists no sizes gets an empty list, so the page can say so. */
export function issueVmSizes(
  providers: readonly Pick<VmProviderCatalogue, "id" | "catalogue">[],
): Readonly<Record<string, readonly DisplaySize[]>> {
  return Object.fromEntries(
    providers.map(({ id, catalogue }) => [
      id,
      catalogue.sizes().map((size) => ({
        ...capacityOf(size),
        hourlyUsd: size.hourlyUsd,
        stoppedHourlyUsd: size.stoppedHourlyUsd,
      })),
    ]),
  );
}

export function issueVmProviderLabel(
  provider: string | null,
  providers: readonly Pick<VmProviderCatalogue, "id" | "label">[] = vmProviders(),
): { providerLabel?: string } {
  const label = providers.find(({ id }) => id === provider)?.label;
  return label === undefined ? {} : { providerLabel: label };
}

export function issueVmCatalog(providers: readonly VmProviderCatalogue[]) {
  const dates = providers.flatMap(({ catalogue }) => catalogue.pricesCheckedOn ?? []);
  return {
    checkedAt: dates.sort()[0] ?? null,
    labels: Object.fromEntries(providers.map(({ id, label }) => [id, label])),
    sizes: issueVmSizes(providers),
    limits: Object.fromEntries(
      providers.flatMap(({ id, catalogue: { limits } }) =>
        limits ? [[id, limits.map(capacityOf)]] : [],
      ),
    ),
  };
}

const compareSizes = (a: Size, b: Size) =>
  a.vcpus - b.vcpus || a.memoryGb - b.memoryGb || a.diskGb - b.diskGb;

export function largestIssueVmSize(sizes: readonly Size[]) {
  const size = sizes.toSorted(compareSizes).at(-1);
  return size ? `${size.vcpus}/${size.memoryGb}/${size.diskGb}` : "none";
}

export class IssueVmTooLargeError extends Error {
  constructor(
    { vcpus, memoryGb, diskGb }: Pick<IssueVmSpec, "vcpus" | "memoryGb" | "diskGb">,
    readonly largest: string,
  ) {
    super(
      `VM request ${vcpus} vCPU / ${memoryGb} GB / ${diskGb ?? 0} GB disk is larger than any available issue VM (largest: ${largest}); lower it in .agents/paws.yaml or add a larger provider`,
    );
  }
}

function fits(size: Size, spec: IssueVmSpec) {
  return (
    size.vcpus >= spec.vcpus && size.memoryGb >= spec.memoryGb && size.diskGb >= (spec.diskGb ?? 0)
  );
}

export function smallestIssueVmSize<T extends Size>(sizes: readonly T[], spec: IssueVmSpec) {
  return sizes.filter((size) => fits(size, spec)).sort(compareSizes)[0];
}

export function requireIssueVmSize<T extends Size>(sizes: readonly T[], spec: IssueVmSpec) {
  const size = smallestIssueVmSize(sizes, spec);
  if (!size) throw new IssueVmTooLargeError(spec, largestIssueVmSize(sizes));
  return size;
}

function wanted({ vcpus, memoryGb, diskGb }: Pick<IssueVmSpec, "vcpus" | "memoryGb" | "diskGb">) {
  return { cpu: vcpus, memoryGb, diskGb: diskGb ?? 0 };
}
export function confirmedIssueVmQuote(catalogue: VmCatalogue, selected: VmSize, ledger = false) {
  const { cpu, memoryGb, diskGb, hourlyUsd } = selected;
  if (
    (catalogue.billedWhile !== "awake" && !(catalogue.billedWhile === "exists" && ledger)) ||
    hourlyUsd === null ||
    !Number.isFinite(hourlyUsd) ||
    hourlyUsd < 0
  )
    return null;
  const price = catalogue.price({ cpu, memoryGb, diskGb });
  if (
    catalogue.billedWhile === "exists" &&
    (hourlyUsd <= 0 ||
      selected.stoppedHourlyUsd !== hourlyUsd ||
      price?.stoppedHourlyUsd !== hourlyUsd)
  )
    return null;
  return price?.hourlyUsd === hourlyUsd ? hourlyUsd : null;
}
export function issueVmHourlyUsd(
  { provider, spec, provisionedSize }: Pick<IssueVm, "provider" | "spec" | "provisionedSize">,
  providers: readonly VmProviderCatalogue[] = vmProviders(),
) {
  const catalogue = providers.find((p) => p.id === provider)?.catalogue;
  if (catalogue?.billedWhile !== "awake") return null;
  if (!provisionedSize) {
    const selected = catalogue.smallest(wanted(spec ?? DEFAULT_ISSUE_VM));
    return selected && confirmedIssueVmQuote(catalogue, selected);
  }
  const price = catalogue.price(wanted(provisionedSize))?.hourlyUsd;
  return price != null && Number.isFinite(price) && price >= 0 ? price : null;
}

export function issueVmAwakeRate(
  interval: Parameters<typeof issueVmHourlyUsd>[0] & { hourlyUsd: number | null },
  providers: readonly VmProviderCatalogue[] = vmProviders(),
) {
  const provider = providers.find(({ id }) => id === interval.provider);
  if (
    interval.hourlyUsd === null &&
    provider?.allocationLedger &&
    provider.catalogue.billedWhile === "exists"
  )
    return "allocation";
  const price = interval.hourlyUsd ?? issueVmHourlyUsd(interval, providers);
  return price !== null && Number.isFinite(price) && price >= 0 ? price : null;
}

export function resolveIssueVm(file: RepositoryVm, need?: TestCapacity): IssueVmSpec {
  const { maxCpus, maxMemoryGb, pinnedCpus, pinnedMemoryGb } = resolveRepositoryVmSettings(file);
  // Why: Guests report slightly less RAM than their advertised size.
  const cpu = need ? Math.ceil(need.cpus + RUNNER_TEST_RESERVE.cpus) : 0;
  const ram = need ? Math.ceil(need.memoryGb + RUNNER_TEST_RESERVE.memoryGb + 0.5) : 0;
  return {
    vcpus: Math.min(
      pinnedCpus ?? Math.max(cpu, file.resources?.cpus ?? DEFAULT_ISSUE_VM.vcpus),
      maxCpus ?? Infinity,
    ),
    memoryGb: Math.min(
      pinnedMemoryGb ?? Math.max(ram, file.resources?.memory_gb ?? DEFAULT_ISSUE_VM.memoryGb),
      maxMemoryGb ?? Infinity,
    ),
    diskGb: file.resources?.disk_gb ?? null,
    packages: file.packages,
  };
}

export function limitTestGrowth(base: IssueVmSpec, requested: IssueVmSpec, sizes: readonly Size[]) {
  const suitable = sizes.filter((size) => fits(size, base));
  if (suitable.some((size) => fits(size, requested))) return requested;
  const largest = suitable.sort(compareSizes).at(-1);
  if (!largest) return base;
  return {
    ...requested,
    vcpus: Math.min(requested.vcpus, largest.vcpus),
    memoryGb: Math.min(requested.memoryGb, largest.memoryGb),
  };
}

export function issueVmAptCommand(packages: string[]) {
  if (!packages.every((name) => /^[a-z0-9][a-z0-9+.-]{0,99}$/.test(name)))
    throw new Error("Invalid issue VM package");
  return [
    "{ sudo env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true; }",
    "sudo apt-get update",
    `sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y ${APT_DPKG_OPTIONS} -- ${packages.join(" ")}`,
  ].join(" && ");
}
