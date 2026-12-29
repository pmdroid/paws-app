import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";
import { runnerList, runnerState } from "./runner-list";

const enrollmentRequest = z.strictObject({
  name: z.string().max(80),
  kind: z.literal("vm_host"),
  vmHost: z.unknown().optional(),
});
const runnerStatus = z.strictObject({ status: runnerState });
const repository =
  /^(?:[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}|local:[0-9A-HJKMNP-TV-Z]{26})$/;
const runnerRepositories = z.strictObject({
  repositories: z.array(z.string().regex(repository)).max(256).nullable(),
});

const enrollment = z.object({
  token: z.string(),
  name: z.string(),
  expiresAt: z.number(),
  config: z.object({ controlPlaneUrl: z.string(), serverCa: z.string().optional() }).nullable(),
});
const ok = z.object({ ok: z.literal(true) });
export const runnerContracts = {
  list: route({
    method: "GET",
    path: "/api/runners",
    summary: "List workspace runners",
    responses: { 200: runnerList, 403: errorBody },
  }),
  enroll: route({
    method: "POST",
    path: "/api/runners/enrollments",
    summary: "Create a VM host enrollment",
    request: enrollmentRequest,
    responses: { 200: enrollment, 400: errorBody, 403: errorBody },
  }),
  status: route({
    method: "POST",
    path: "/api/runners/:id/status",
    summary: "Change runner status",
    request: runnerStatus,
    responses: { 200: ok, 403: errorBody },
  }),
  repositories: route({
    method: "POST",
    path: "/api/runners/:id/repositories",
    summary: "Set the runner repository allowlist",
    request: runnerRepositories,
    responses: { 200: ok, 400: errorBody, 403: errorBody },
  }),
};

export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(runnerContracts);
