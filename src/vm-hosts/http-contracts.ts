import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

const machine = { cpuCount: z.number().nullable(), memoryTotalBytes: z.number().nullable() };
const host = z.object({ runnerId: z.string(), vmHost: z.boolean(), ...machine });
const path = "/api/runners/:id/vm-host";
const responses = { 200: host, 403: errorBody, 404: errorBody };
export const vmHostContracts = {
  GET: route({ method: "GET", path, summary: "Read whether a runner is a VM host", responses }),
  PUT: route({
    method: "PUT",
    path,
    summary: "Turn a runner into a VM host",
    responses: { ...responses, 409: errorBody },
  }),
  DELETE: route({
    method: "DELETE",
    path,
    summary: "Stop hosting issue VMs",
    responses: { ...responses, 409: errorBody },
  }),
};

const workspaceHost = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  online: z.boolean(),
  vmsInUse: z.number(),
  hasRoom: z.boolean(),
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
