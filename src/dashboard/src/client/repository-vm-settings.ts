import { esc } from "./format";

type Size = readonly [number | null, number | null];

export type VmRepository = {
  repository: string;
  maxCpus: number | null;
  maxMemoryGb: number | null;
  pinnedCpus: number | null;
  pinnedMemoryGb: number | null;
  request: {
    resources?: { cpus?: number; memory_gb?: number; disk_gb?: number };
    packages: string[];
    error?: string;
  };
};

export type VmSettings = { repositories: VmRepository[]; sizes: [number, number][] };
export type VmDraft = { cap: string; pin: string };
export const VM_SETTINGS_PATH = "/api/settings/repository-vm";

const sizeKey = (size: Size) => size.join("/");
const sizeLabel = ([cpus, memory]: Size) =>
  [cpus === null ? "" : `${cpus} vCPU`, memory === null ? "" : `${memory} GB`]
    .filter(Boolean)
    .join(" / ");
const capOf = (entry: VmRepository): Size => [entry.maxCpus, entry.maxMemoryGb];
const pinOf = (entry: VmRepository): Size => [entry.pinnedCpus, entry.pinnedMemoryGb];

export function vmUpdate(entry: VmRepository, { cap, pin }: VmDraft) {
  const values = (key: string) => key.split("/").map((value) => (value ? Number(value) : null));
  const [maxCpus, maxMemoryGb] = values(cap);
  const [pinnedCpus, pinnedMemoryGb] = values(pin);
  return {
    ...(cap === sizeKey(capOf(entry)) ? {} : { maxCpus, maxMemoryGb }),
    ...(pin === sizeKey(pinOf(entry)) ? {} : { pinnedCpus, pinnedMemoryGb }),
  };
}

function picker(
  label: string,
  name: string,
  index: number,
  saved: Size,
  value: string,
  sizes: Size[],
  empty: string,
) {
  const choices = new Map(
    ([[null, null], ...sizes, saved] as Size[]).map((size) => [
      sizeKey(size),
      sizeLabel(size) || empty,
    ]),
  );
  return `<div class="settings-field"><label for="vm-${name}-${index}">${label}</label><select id="vm-${name}-${index}" name="${name}">${[
    ...choices,
  ]
    .map(
      ([key, text]) => `<option value="${key}" ${key === value ? "selected" : ""}>${text}</option>`,
    )
    .join("")}</select></div>`;
}

export function repositoryVmMarkup(
  entry: VmRepository,
  index: number,
  sizes: VmSettings["sizes"],
  editable: boolean,
  draft: VmDraft | undefined,
  saving: boolean,
  feedback: { error: boolean; text: string } | undefined,
): string {
  const { resources, packages, error } = entry.request;
  const { cpus, memory_gb, disk_gb } = resources ?? {};
  const requestSize = [
    sizeLabel([cpus ?? null, memory_gb ?? null]),
    disk_gb === undefined ? "" : `${disk_gb} GB disk`,
  ]
    .filter(Boolean)
    .join(" / ");
  const request = error
    ? `<p class="err">${esc(error)}</p>`
    : `<p>${requestSize ? `Requested ${requestSize}` : resources || packages.length ? "No size requested. Default 4 vCPU / 8 GB." : "No vm.yaml: default 4 vCPU / 8 GB"}</p>`;
  const aboveCap =
    (cpus !== undefined && entry.maxCpus !== null && cpus > entry.maxCpus) ||
    (memory_gb !== undefined && entry.maxMemoryGb !== null && memory_gb > entry.maxMemoryGb);
  const cap = capOf(entry);
  const pin = pinOf(entry);
  const controls = editable
    ? `<form class="settings-fields" data-repository-vm="${index}"><fieldset class="settings-fields" ${saving ? "disabled" : ""}><div class="grid min-w-0 gap-3 sm:grid-cols-2">${picker("VM cap", "cap", index, cap, draft?.cap ?? sizeKey(cap), sizes, "No cap")}${picker("VM pin", "pin", index, pin, draft?.pin ?? sizeKey(pin), sizes, "No pin")}</div></fieldset><button id="vm-save-${index}" class="btn primary" type="submit" aria-disabled="${saving}">${saving ? "Saving…" : "Save VM settings"}</button></form>`
    : `<p>VM cap: ${sizeLabel(cap) || "No cap"}</p><p>VM pin: ${sizeLabel(pin) || "No pin"}</p>`;
  return `<section class="col mt-3 pb-2"><h4>VM</h4>${request}${aboveCap ? '<p class="warn" role="status">The VM request exceeds the cap.</p>' : ""}<p>Packages: ${packages.length ? esc(packages.join(", ")) : "None requested"}</p><p class="sub">Installed in issue VMs only</p>${controls}${feedback ? `<p ${feedback.error ? 'class="err" role="alert"' : 'role="status"'}>${esc(feedback.text)}</p>` : ""}</section>`;
}
