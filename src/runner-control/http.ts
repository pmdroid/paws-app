import { ContractBodyError, ContractResponseError, readBody, send } from "../http-contract";
import { runnerContracts as routes } from "./http-contracts";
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
const CONTROL_BODY_LIMIT = 24_576;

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
      let contract: (typeof routes)[keyof typeof routes] = routes.list;
      try {
        if (path === "/api/runners" && request.method === "GET")
          return send(contract, 200, {
            runners: (await control.list(principal, sessionIds)).map((runner) => ({
              ...runner,
              ...(options.hostWarnings?.(runner.id).length
                ? { hostWarnings: options.hostWarnings(runner.id) }
                : {}),
            })),
            serverVersion: control.serverVersion(),
            latestRunnerVersion: (await options.latestRunnerVersion?.()) ?? null,
          });
        if (path === "/api/runners/enrollments" && request.method === "POST") {
          contract = routes.enroll;
          const input = await readBody(routes.enroll, request, CONTROL_BODY_LIMIT);
          const config = (await options.hostConfig?.()) ?? null;
          const created = await control.createEnrollment(principal, input);
          const name = created.name ?? input.name.trim();
          return send(contract, 200, { ...created, name, config });
        }
        const match = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/status$/.exec(path);
        if (match && request.method === "POST") {
          contract = routes.status;
          const { status } = await readBody(routes.status, request, CONTROL_BODY_LIMIT);
          await control.setStatus(principal, match[1]!, status);
          return send(contract, 200, { ok: true });
        }
        const repositories = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/repositories$/.exec(path);
        if (repositories && request.method === "POST") {
          contract = routes.repositories;
          const input = await readBody(routes.repositories, request, CONTROL_BODY_LIMIT);
          await control.setRepositories(principal, repositories[1]!, input.repositories);
          return send(contract, 200, { ok: true });
        }
        return null;
      } catch (error) {
        if (error instanceof ContractResponseError) throw error;
        if (error instanceof ContractBodyError && error.issues.length) {
          if (contract === routes.enroll)
            return send(contract, 400, { error: 'A runner enrollment needs "kind": "vm_host".' });
          if (contract === routes.repositories)
            return send(contract, 400, {
              error: "Repositories must be owner/repo names, at most 256.",
            });
        }
        journalCaught(error, "http.browser.json", null);
        if (error instanceof RunnerEnrollmentInvalid)
          return send(contract, 400, { error: error.message });
        if (error instanceof VmHostEnrollmentForbidden)
          return send(contract, 403, { error: error.message });
        return send(contract, 403, { error: "Runner access denied or request is invalid." });
      }
    },
  };
}
