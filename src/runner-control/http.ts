import { ContractBodyError, errorBody, route, readBody, send } from "../http-contract";
import { runnerList, runnerState } from "./runner-list";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { journalCaught } from "../journal";
import { z } from "zod";
import type { WorkspacePrincipal } from "../workspace";
import {
  RunnerEnrollmentDenied,
  RunnerEnrollmentInvalid,
  VmHostEnrollmentForbidden,
  type RunnerControl,
} from "./control";

const hostEnrollment = z
  .object({
    token: z
      .string()
      .min(16)
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/),
    name: z.string().max(80),
  })
  .strip();
const enrollmentRequest = z
  .object({
    name: z.string().max(80),
    kind: z.literal("vm_host"),
    vmHost: z.unknown().optional(),
  })
  .strict();
const CONTROL_BODY_LIMIT = 24_576;
const runnerStatus = z.object({ status: runnerState }).strict();
const runnerRepositories = z
  .object({
    repositories: z
      .array(
        z
          .string()
          .regex(/^(?:[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}|local:[0-9A-HJKMNP-TV-Z]{26})$/),
      )
      .max(256)
      .nullable(),
  })
  .strict();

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

type RunnerContract = (typeof runnerContracts)[keyof typeof runnerContracts];

export type RunnerHostConfig = {
  controlPlaneUrl: string;
  serverCa?: string;
};

export function createRunnerHttp(
  control: RunnerControl,
  options: {
    hostWarnings?: (runnerId: string) => readonly string[];
    hostConfig?: () => Promise<RunnerHostConfig | null>;
    latestRunnerVersion?: () => Promise<string | null>;
  } = {},
) {
  let enrolling = 0;
  return {
    // Security: `plain` is true only from an http enrollment address, which the operator chose; the dashboard's server takes runners over HTTPS alone.
    async hostEnrollment(request: Request, plain = false): Promise<Response> {
      if (!plain && new URL(request.url).protocol !== "https:")
        return jsonResponse({ error: "HTTPS is required." }, 400);
      if (request.method !== "POST") return jsonResponse({ error: "Use POST." }, 405);
      if (enrolling >= 4)
        return jsonResponse({ error: "Enrollment is busy. Try again shortly." }, 429);
      enrolling += 1;
      try {
        const parsed = hostEnrollment.safeParse(
          await readBoundedJson(request, CONTROL_BODY_LIMIT).catch((caughtError2) => {
            journalCaught(caughtError2, "http.hostEnrollment.readJson", null);
            return undefined;
          }),
        );
        if (!parsed.success)
          return jsonResponse({ error: "Runner enrollment request is invalid." }, 400);
        return jsonResponse(await control.enroll(parsed.data));
      } catch (error) {
        journalCaught(error, "http.hostEnrollment.safeParse", null);
        if (error instanceof RunnerEnrollmentDenied)
          return jsonResponse({ error: "Runner enrollment token is invalid or expired." }, 401);
        return jsonResponse({ error: "Runner enrollment request is invalid or unavailable." }, 400);
      } finally {
        enrolling -= 1;
      }
    },
    async browser(
      request: Request,
      principal: WorkspacePrincipal,
      sessionIds: readonly string[],
    ): Promise<Response | null> {
      const path = new URL(request.url).pathname;
      async function respond(contract: RunnerContract, run: () => Promise<unknown>) {
        let body: unknown;
        try {
          body = await run();
        } catch (error) {
          journalCaught(error, "http.browser.json", null);
          if (error instanceof ContractBodyError && error.issues.length) {
            if (contract === runnerContracts.enroll)
              return send(contract, 400, { error: 'A runner enrollment needs "kind": "vm_host".' });
            if (contract === runnerContracts.repositories)
              return send(contract, 400, {
                error: "Repositories must be owner/repo names, at most 256.",
              });
          }
          if (contract === runnerContracts.enroll && error instanceof RunnerEnrollmentInvalid)
            return send(contract, 400, { error: error.message });
          if (error instanceof VmHostEnrollmentForbidden)
            return send(contract, 403, { error: error.message });
          return send(contract, 403, { error: "Runner access denied or request is invalid." });
        }
        return send(contract, 200, body);
      }

      if (path === runnerContracts.list.path && request.method === "GET")
        return respond(runnerContracts.list, async () => ({
          runners: (await control.list(principal, sessionIds)).map((runner) => {
            const hostWarnings = options.hostWarnings?.(runner.id);
            return hostWarnings?.length ? { ...runner, hostWarnings } : runner;
          }),
          serverVersion: control.serverVersion(),
          latestRunnerVersion: (await options.latestRunnerVersion?.()) ?? null,
        }));
      if (path === runnerContracts.enroll.path && request.method === "POST")
        return respond(runnerContracts.enroll, async () => {
          const input = await readBody(runnerContracts.enroll, request, CONTROL_BODY_LIMIT);
          const config = (await options.hostConfig?.()) ?? null;
          const created = await control.createEnrollment(principal, input);
          return { ...created, name: created.name ?? input.name.trim(), config };
        });
      const match = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/status$/.exec(path);
      if (match && request.method === "POST")
        return respond(runnerContracts.status, async () => {
          const { status } = await readBody(runnerContracts.status, request, CONTROL_BODY_LIMIT);
          await control.setStatus(principal, match[1]!, status);
          return { ok: true };
        });
      const repositories = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/repositories$/.exec(path);
      if (repositories && request.method === "POST")
        return respond(runnerContracts.repositories, async () => {
          const parsed = await readBody(runnerContracts.repositories, request, CONTROL_BODY_LIMIT);
          await control.setRepositories(principal, repositories[1]!, parsed.repositories);
          return { ok: true };
        });
      return null;
    },
  };
}
