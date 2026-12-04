import { BOAT_SIZES, loadSettings, MEMBER_VM_PROVIDERS } from "../config";
import {
  clearRepositoryVmSettingSteps,
  listWorkspaceRepositoryNamesSteps,
  listWorkspaceRepositoriesSteps,
  repositoryVmSettingsSteps,
  workspaceVmHostsSteps,
  changeRepositoryVmSettingSteps,
  type Db,
  type RepositoryVmSettingFields,
} from "../db";
import { journalCaught } from "../journal";
import { resolveRepositoryVmSettings, type RepositoryVm } from "../repository-config";
import { isWorkspaceAdmin } from "../workspace";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const REPOSITORY_VM_SETTINGS_PATH = "/api/settings/repository-vm";

export type RepositoryVmSettingsOptions = {
  store: Db;
  csrfToken: string;
  workspaceId: string;
  readVm: (repository: string) => Promise<RepositoryVm & { error?: string }>;
  home?: string;
  instaBoxSizes?: () => Promise<[number, number][] | null>;
  trustedOrigin?: string;
  role?: string;
  teamIds?: readonly string[];
  userId?: string;
  audit: (action: string, subject: string) => Promise<void>;
  now?: () => number;
};

type Size = readonly [number, number];

const FIELDS = ["maxCpus", "maxMemoryGb", "pinnedCpus", "pinnedMemoryGb"] as const;
const LIMITS: Record<string, number> = { Cpus: 64, MemoryGb: 256 };

function canAdminister(options: RepositoryVmSettingsOptions): boolean {
  return options.role === undefined || isWorkspaceAdmin(options.role);
}

export async function handleRepositoryVmSettingsRequest(
  request: Request,
  options: RepositoryVmSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== REPOSITORY_VM_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json(
      { error: "Repository VM settings are only available on the local Paws origin" },
      403,
    );
  if (!canAdminister(options) && request.method !== "GET")
    return json({ error: "Only workspace admins can change repository VM settings." }, 403);
  try {
    if (request.method === "GET") return json(await listing(options));
    if (request.method !== "PUT" && request.method !== "DELETE")
      return json({ error: "Method not allowed" }, 405);
    return await change(request, options);
  } catch (error) {
    journalCaught(error, "repository-vm.handleRequest", null);
    return json({ error: "Repository VM settings could not be read or saved" }, 503);
  }
}

async function listing(options: RepositoryVmSettingsOptions) {
  const admin = canAdminister(options);
  const { names, stored } = await options.store.run(function* (q) {
    const listed = admin
      ? yield* listWorkspaceRepositoryNamesSteps(q, options.workspaceId)
      : [
          ...new Map(
            (yield* listWorkspaceRepositoriesSteps(q, options.workspaceId))
              .filter(({ teamId }) => options.teamIds?.includes(teamId))
              .map(({ repository }) => [repository.toLowerCase(), repository]),
          ).values(),
        ];
    return {
      names: listed,
      stored: yield* repositoryVmSettingsSteps(q, options.workspaceId, listed),
    };
  });
  const rows = new Map(stored.map((row) => [row.repository, row]));
  const repositories = await Promise.all(
    names.map(async (repository) => {
      const row = rows.get(repository.toLowerCase());
      const file = await options
        .readVm(repository)
        .catch((error: unknown): RepositoryVm & { error?: string } => {
          journalCaught(error, "repository-vm.readVm", null);
          return { packages: [], error: "`.agents/paws.yaml` could not be read" };
        });
      const { values, source } = resolveRepositoryVmSettings(file, row);
      const { max: _max, pinned: _pinned, ...request } = file;
      return {
        repository,
        ...values,
        source,
        request,
        ...(admin ? { updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null } : {}),
      };
    }),
  );
  return { repositories, sizes: admin ? await offeredSizes(options) : [] };
}

async function offeredSizes(options: RepositoryVmSettingsOptions): Promise<Size[]> {
  const sizes: Size[] = [...BOAT_SIZES];
  if (options.home !== undefined) {
    const configured = loadSettings(options.home).vmSizes?.sizes ?? {};
    for (const provider of MEMBER_VM_PROVIDERS) {
      const size = configured[provider];
      if (size?.cpu !== undefined && size.memoryGb !== undefined)
        sizes.push([size.cpu, size.memoryGb]);
    }
  }
  sizes.push(
    ...((await (options.instaBoxSizes?.() ?? Promise.resolve(null)).catch((error: unknown) => {
      journalCaught(error, "repository-vm.instaBoxSizes", null);
      return null;
    })) ?? []),
  );
  const hosts = await options.store.run((q) => workspaceVmHostsSteps(q, options.workspaceId));
  sizes.push(...hosts.map((machine): Size => [machine.host.vmVcpus, machine.host.vmMemoryGb]));
  const unique = new Map(sizes.map((size) => [`${size[0]}/${size[1]}`, size]));
  return [...unique.values()].toSorted((a, b) => a[0] - b[0] || a[1] - b[1]);
}

function parsed(
  body: Record<string, unknown>,
  saved: RepositoryVmSettingFields,
  sizes: Size[] | null,
): RepositoryVmSettingFields | string {
  const unknown = Object.keys(body).find(
    (key) => key !== "repository" && !FIELDS.some((field) => field === key),
  );
  if (unknown !== undefined) return `Unknown field ${unknown}. Use ${FIELDS.join(", ")}.`;
  const next = Object.fromEntries(
    FIELDS.map((key) => [key, key in body ? body[key] : saved[key]]),
  ) as RepositoryVmSettingFields;
  for (const kind of ["max", "pinned"])
    for (const [unit, max] of Object.entries(LIMITS)) {
      const value = next[`${kind}${unit}` as keyof RepositoryVmSettingFields];
      if (value !== null && (typeof value !== "number" || !(value > 0) || value > max))
        return `${kind}${unit} must be a number above 0 and at most ${max}, or null.`;
    }
  const { pinnedCpus: cpus, pinnedMemoryGb: memory } = next;
  if ((cpus === null) !== (memory === null))
    return "Pin both pinnedCpus and pinnedMemoryGb, or neither.";
  if (cpus === null || memory === null) return next;
  if (sizes !== null && !sizes.some(([c, m]) => c === cpus && m === memory))
    return `No offered VM size is ${cpus} vCPU / ${memory} GB. Use ${sizes.map(([c, m]) => `${c}/${m}`).join(", ")}.`;
  if (
    (next.maxCpus !== null && cpus > next.maxCpus) ||
    (next.maxMemoryGb !== null && memory > next.maxMemoryGb)
  )
    return "The pinned size must not exceed the cap.";
  return next;
}

async function change(request: Request, options: RepositoryVmSettingsOptions): Promise<Response> {
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let body: unknown;
  try {
    body = await readJson(request);
  } catch (error) {
    journalCaught(error, "repository-vm.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  if (!isRecord(body) || typeof body.repository !== "string")
    return json({ error: "Send the repository as owner/repo." }, 400);
  const wanted = body.repository.toLowerCase();
  const names = await options.store.run((q) =>
    listWorkspaceRepositoryNamesSteps(q, options.workspaceId),
  );
  const repository = names.find((name) => name.toLowerCase() === wanted);
  if (repository === undefined)
    return json({ error: `${body.repository} is not in this workspace's repositories.` }, 404);
  if (request.method === "DELETE") {
    await options.store.transaction((q) =>
      clearRepositoryVmSettingSteps(q, options.workspaceId, repository),
    );
    await options.audit("settings.repository-vm", `Cleared the VM settings of ${repository}`);
    return json(await listing(options));
  }
  const { source } = resolveRepositoryVmSettings(await options.readVm(repository));
  const locked = FIELDS.find((key) => Object.hasOwn(body, key) && source[key] === "paws.yaml");
  if (locked) return json({ error: `${locked} comes from .agents/paws.yaml on main` }, 409);
  const fields = body;
  const sizes =
    "pinnedCpus" in body || "pinnedMemoryGb" in body ? await offeredSizes(options) : null;
  let next: RepositoryVmSettingFields;
  try {
    next = await options.store.transaction((q) =>
      changeRepositoryVmSettingSteps(q, {
        workspaceId: options.workspaceId,
        repository,
        now: (options.now ?? Date.now)(),
        updatedBy: options.userId ?? null,
        change: (saved) => parsed(fields, saved, sizes),
      }),
    );
  } catch (error) {
    if (error instanceof RangeError) return json({ error: error.message }, 400);
    throw error;
  }
  await options.audit(
    "settings.repository-vm",
    `Set the VM settings of ${repository}: cap ${next.maxCpus ?? "none"} vCPU / ${next.maxMemoryGb ?? "none"} GB, pin ${next.pinnedCpus === null ? "none" : `${next.pinnedCpus} vCPU / ${next.pinnedMemoryGb} GB`}`,
  );
  return json(await listing(options));
}
