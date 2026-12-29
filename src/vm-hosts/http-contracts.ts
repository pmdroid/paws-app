import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

function setting(min: number, max: number) {
  const error = `must be a whole number from ${min} to ${max}.`;
  return z.int({ error }).min(min, error).max(max, error);
}

const settingsSchema = z.object({
  vmVcpus: setting(1, 32),
  vmMemoryGb: setting(1, 128),
  vmDiskGb: setting(10, 500),
  reserveVcpus: setting(0, 64),
  reserveMemoryGb: setting(0, 256),
  slotCap: setting(1, 64).nullable(),
});
const reason = z.enum(["cpu", "memory", "disk", "cap", "unknown"]);
const host = z.object({
  runnerId: z.string(),
  vmHost: z.boolean(),
  settings: settingsSchema,
  cpuCount: z.number().nullable(),
  memoryTotalBytes: z.number().nullable(),
  slots: z.object({ slots: z.number(), reason }),
});
const path = "/api/runners/:id/vm-host";
const responses = { 200: host, 403: errorBody, 404: errorBody };
export const vmHostContracts = {
  GET: route({ method: "GET", path, summary: "Read VM host settings and capacity", responses }),
  PUT: route({
    method: "PUT",
    path,
    summary: "Set up or resize a VM host",
    request: settingsSchema.partial().strict(),
    responses: { ...responses, 400: errorBody, 409: errorBody },
  }),
  DELETE: route({
    method: "DELETE",
    path,
    summary: "Stop hosting issue VMs",
    responses: { ...responses, 409: errorBody },
  }),
};

export function settingsError(issues: z.core.$ZodIssue[]) {
  const unknown = issues.find((issue) => issue.code === "unrecognized_keys");
  if (unknown) return `Unknown VM host setting: ${unknown.keys[0]}`;
  const first = issues[0]!;
  return first.path.length
    ? `${String(first.path[0])} ${first.message}`
    : "Send the VM host settings as a JSON object.";
}

const workspaceHost = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  online: z.boolean(),
  slots: z.object({ used: z.number(), total: z.number() }),
  vm: z.object({ vcpus: z.number(), memoryGb: z.number(), diskGb: z.number() }),
  addedBy: z.string().nullable(),
});
export const vmHostsListContract = route({
  method: "GET",
  path: "/api/vm-hosts",
  summary: "List workspace VM hosts",
  responses: { 200: z.object({ hosts: workspaceHost.array() }), 403: errorBody, 405: errorBody },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [
  ...Object.values(vmHostContracts),
  vmHostsListContract,
];
