import { runnerFailureStatus, MINIMUM_RUNNER_VERSION } from "../runner-protocol";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { journalCaught } from "../journal";
import { z } from "zod";
import { RunnerAgentUpdateError, RunnerConcurrencyError } from "../db";
import { RUNNER_CODING_AGENTS, RunnerAgentVersionSchema } from "../runner-protocol";
import type { RunnerPeer } from "../runner-identity";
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
    csr: z.string().max(16_384),
  })
  .strict();
const enrollmentRequest = z
  .object({
    name: z.string().max(80),
    kind: z.enum(["personal", "vm_host"]).optional(),
    vmHost: z.unknown().optional(),
    ownerUserId: z.string().optional(),
  })
  .strict();
const CONTROL_BODY_LIMIT = 24_576;
const certificate = z.object({ csr: z.string().max(16_384) }).strict();
const runnerStatus = z
  .object({ status: z.enum(["active", "paused", "draining", "revoked"]) })
  .strict();
const runnerConcurrency = z.object({ concurrency: z.number().int().min(1).max(16) }).strict();
const runnerRepositories = z
  .object({
    repositories: z
      .array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/))
      .max(256)
      .nullable(),
  })
  .strict();
const agentUpdate = z.object({ version: RunnerAgentVersionSchema }).strict();
const agentNames = RUNNER_CODING_AGENTS.join("|");
const agentPath = new RegExp(
  `^/api/runners/([0-9A-HJKMNP-TV-Z]{26})/coding-agents/(${agentNames})/update$`,
);

export type RunnerHostConfig = {
  controlPlaneUrl: string;
  runnerApiUrl: string;
};

export function createRunnerHttp(
  control: RunnerControl,
  options: {
    hostWarnings?: (runnerId: string) => readonly string[];
    /** What a new host's config needs: this Paws's endpoints and the repositories it may run. */
    hostConfig?: () => Promise<RunnerHostConfig | null>;
    latestRunnerVersion?: () => Promise<string | null>;
  } = {},
) {
  let enrolling = 0;
  return {
    /**
     * `POST /api/runner-enrollments`: the host posts its token, name and CSR once and receives
     * its identity. A used, expired or unknown token answers 401.
     */
    async hostEnrollment(request: Request): Promise<Response> {
      if (new URL(request.url).protocol !== "https:")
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
      try {
        if (path === "/api/runners" && request.method === "GET")
          return jsonResponse({
            runners: (await control.list(principal, sessionIds)).map((runner) => ({
              ...runner,
              ...(options.hostWarnings?.(runner.id).length
                ? { hostWarnings: options.hostWarnings(runner.id) }
                : {}),
            })),
            serverVersion: control.serverVersion(),
            latestRunnerVersion: (await options.latestRunnerVersion?.()) ?? null,
            minimumRunnerVersion: MINIMUM_RUNNER_VERSION.join("."),
            agentVersions: await control.agentVersions(),
          });
        if (path === "/api/runners/enrollments" && request.method === "POST") {
          const input = enrollmentRequest.parse(await readBoundedJson(request, CONTROL_BODY_LIMIT));
          const config = (await options.hostConfig?.()) ?? null;
          return jsonResponse({
            ...(await control.createEnrollment(principal, { ...input, addedByAdmin: true })),
            config,
          });
        }
        const match = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/status$/.exec(path);
        if (match && request.method === "POST") {
          await control.setStatus(
            principal,
            match[1]!,
            runnerStatus.parse(await readBoundedJson(request, CONTROL_BODY_LIMIT)).status,
          );
          return jsonResponse({ ok: true });
        }
        const concurrency = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/concurrency$/.exec(path);
        if (concurrency && request.method === "POST") {
          await control.setConcurrency(
            principal,
            concurrency[1]!,
            runnerConcurrency.parse(await readBoundedJson(request, CONTROL_BODY_LIMIT)).concurrency,
          );
          return jsonResponse({ ok: true });
        }
        const repositories = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/repositories$/.exec(path);
        if (repositories && request.method === "POST") {
          const parsed = runnerRepositories.safeParse(
            await readBoundedJson(request, CONTROL_BODY_LIMIT),
          );
          if (!parsed.success)
            return jsonResponse(
              { error: "Repositories must be owner/repo names, at most 256." },
              400,
            );
          await control.setRepositories(principal, repositories[1]!, parsed.data.repositories);
          return jsonResponse({ ok: true });
        }
        if (path === "/api/runners/coding-agents/update-all" && request.method === "POST")
          return jsonResponse({ requested: await control.updateAllAgents(principal) });
        const agent = agentPath.exec(path);
        if (agent && request.method === "POST") {
          const [, runnerId, name] = agent;
          const { version } = agentUpdate.parse(await readBoundedJson(request, CONTROL_BODY_LIMIT));
          await control.updateAgent(principal, runnerId!, name!, version);
          return jsonResponse({ ok: true, version });
        }
        return null;
      } catch (error) {
        journalCaught(error, "http.browser.json", null);
        if (
          error instanceof RunnerConcurrencyError ||
          error instanceof RunnerAgentUpdateError ||
          error instanceof RunnerEnrollmentInvalid
        )
          return jsonResponse({ error: error.message }, 400);
        if (error instanceof VmHostEnrollmentForbidden)
          return jsonResponse({ error: error.message }, 403);
        return jsonResponse({ error: "Runner access denied or request is invalid." }, 403);
      }
    },
    async runner(request: Request, peer: RunnerPeer): Promise<Response | null> {
      if (new URL(request.url).pathname !== "/v1/certificate") return null;
      if (request.method !== "POST") return jsonResponse({ error: "Use POST." }, 405);
      try {
        const input = certificate.parse(await readBoundedJson(request, CONTROL_BODY_LIMIT));
        return jsonResponse(await control.renew(peer, input.csr));
      } catch (caughtError3) {
        journalCaught(caughtError3, "http.runner.parse", null);
        return jsonResponse(
          { error: "Runner certificate renewal denied." },
          runnerFailureStatus(caughtError3),
        );
      }
    },
  };
}
