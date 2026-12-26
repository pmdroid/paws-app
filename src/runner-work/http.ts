import { journalCaught } from "../journal";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import type { RunFileObjects } from "../run-files";
import { readSkillBundle } from "../skills";
import { z } from "zod";
import {
  CLOSEOUT_LIVE_OUTPUT_MAX_BYTES,
  ProviderSignInRefused,
  PLUGIN_SIGN_IN,
  RunnerAccountCapabilitySchema,
  RunnerAgentCredentialUploadSchema,
  RunnerCredentialRefreshRequestSchema,
  RunnerCredentialRefreshReturnSchema,
  RunnerHostStatusSchema,
  RunnerFilesystemsSchema,
  RunnerReleaseVersionSchema,
  RunnerTerminationSchema,
  RunnerInstalledAgentsSchema,
  RunnerInstalledRuntimesSchema,
  RunnerPackageStatusSchema,
  RunnerInstalledSkillsSchema,
  RunnerSkillSchema,
  withRejectedFields,
  withoutJournalTime,
} from "../runner-protocol";
import { RunnerEventSchema, type RunnerWork } from "./control";
import { runnerFailureStatus } from "./failure";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const empty = z.object({});
const WORK_BODY_LIMIT = 73_728;
const EVENT_BODY_LIMIT = 6 * CLOSEOUT_LIVE_OUTPUT_MAX_BYTES + 32_768;
const heartbeat = RunnerHostStatusSchema.extend({
  upgradingTo: RunnerReleaseVersionSchema.optional(),
  filesystems: RunnerFilesystemsSchema.optional(),
  terminated: z.array(RunnerTerminationSchema).max(64).optional(),
  capacity: z.number().int().min(1).max(16).optional(),
  ceiling: z.number().int().min(1).max(16).optional(),
  conversationConcurrency: z.number().int().min(0).max(16).optional(),
  skills: RunnerInstalledSkillsSchema.optional(),
  runtimes: RunnerInstalledRuntimesSchema.optional(),
  agents: RunnerInstalledAgentsSchema.optional(),
  packages: RunnerPackageStatusSchema.optional(),
  live: z
    .array(z.object({ runId: id, generation, renew: z.literal(false).optional() }))
    .max(64)
    .optional(),
  liveAfter: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  accounts: RunnerAccountCapabilitySchema.optional(),
  repositories: z
    .array(z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/))
    .max(256)
    .nullable()
    .optional(),
});
const grant = z.object({ commandId: id, generation });
const event = z.object({
  runId: id,
  generation,
  sequence: generation,
  event: z.preprocess(withoutJournalTime, RunnerEventSchema),
});

function* strippedFields(raw: unknown, parsed: unknown, prefix = ""): Generator<string> {
  if (!raw || !parsed || typeof raw !== "object" || typeof parsed !== "object") return;
  const known = parsed as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw)) {
    const path = prefix + key;
    if (Object.hasOwn(known, key)) yield* strippedFields(value, known[key], path + ".");
    else yield JSON.stringify(path).slice(1, -1);
  }
}

export function createRunnerWorkHttp(
  work: RunnerWork,
  options: {
    skillsRoot?: string;
    skillObjects?: RunFileObjects;
    log?: (line: string) => void;
  } = {},
) {
  const warned = new Set<string>();
  const log = options.log ?? console.warn;
  return async (request: Request, runnerId: string, runnerName = runnerId) => {
    const { pathname: path, searchParams } = new URL(request.url);
    try {
      if (path === "/v1/commands" && request.method === "GET")
        return jsonResponse({
          commands: await work.commands(runnerId, {
            agentImplementations: searchParams.get("agentImplementations") === "1",
            pluginPrograms: searchParams.get("pluginPrograms") === "1",
            providerLaunch: searchParams.get("providerLaunch") === "1",
            closeoutStopLimits: searchParams.get("closeoutStopLimits") === "1",
            reviewFallback: searchParams.get("reviewFallback") === "1",
            testRetries: searchParams.get("testRetries") === "1",
          }),
        });
      if (path === "/v1/heartbeat" && request.method === "POST") {
        const raw = await readBoundedJson(request, WORK_BODY_LIMIT);
        const parsed = heartbeat.parse(raw);
        const {
          capacity,
          ceiling,
          skills,
          runtimes,
          agents,
          live,
          repositories,
          terminated,
          liveAfter,
          accounts,
          conversationConcurrency,
          packages: _packages,
          ...host
        } = parsed;
        if (!warned.has(runnerId)) {
          const fields = [...strippedFields(raw, parsed)];
          if (fields.length) {
            warned.add(runnerId);
            log(`runner ${runnerName} sent unknown heartbeat fields: ${fields.join(", ")}`);
          }
        }
        return jsonResponse(
          await work.heartbeat(
            runnerId,
            capacity ?? 1,
            host,
            ceiling,
            skills,
            runtimes,
            agents,
            live,
            repositories,
            terminated,
            liveAfter,
            accounts,
            conversationConcurrency,
            searchParams.get("pluginPrograms") === "1",
            searchParams.get("agentImplementations") === "1",
          ),
        );
      }
      if (path === "/v1/agent-credentials/current" && request.method === "POST") {
        const input = RunnerAgentCredentialUploadSchema.pick({ accountId: true }).parse(
          await readBoundedJson(request, WORK_BODY_LIMIT),
        );
        return jsonResponse(await work.currentCredential(runnerId, input.accountId));
      }
      if (path === "/v1/agent-credentials/refresh" && request.method === "POST") {
        const input = RunnerCredentialRefreshRequestSchema.parse(
          await readBoundedJson(request, WORK_BODY_LIMIT),
        );
        return jsonResponse(await work.refreshCredential(runnerId, input));
      }
      if (path === "/v1/agent-credentials/refresh-result" && request.method === "POST") {
        const input = RunnerCredentialRefreshReturnSchema.parse(
          await readBoundedJson(request, 1_310_720),
        );
        return jsonResponse({ result: await work.finishCredentialRefresh(runnerId, input) });
      }
      if (path === "/v1/agent-credentials" && request.method === "POST") {
        const upload = RunnerAgentCredentialUploadSchema.parse(
          await readBoundedJson(request, 1_310_720),
        );
        return jsonResponse({ result: await work.storeCredential(runnerId, upload) });
      }
      const download = /^\/v1\/skills\/([^/]+)\/([^/]+)$/.exec(path);
      if (download && request.method === "GET" && options.skillsRoot) {
        const skill = await work.skillBundle(
          runnerId,
          RunnerSkillSchema.shape.name.parse(decodeURIComponent(download[1]!)),
          RunnerSkillSchema.shape.version.parse(decodeURIComponent(download[2]!)),
          options.skillObjects !== undefined,
        );
        const file = await readSkillBundle(options.skillsRoot, skill, options.skillObjects);
        if (file === null) return jsonResponse({ error: "Skill bundle is missing." }, 404);
        return new Response(file, {
          headers: { "content-type": "application/gzip", "cache-control": "no-store" },
        });
      }
      const acknowledgment = /^\/v1\/commands\/([^/]+)\/ack$/.exec(path);
      if (acknowledgment && request.method === "POST") {
        empty.parse(await readBoundedJson(request, WORK_BODY_LIMIT));
        await work.acknowledge(runnerId, id.parse(decodeURIComponent(acknowledgment[1]!)));
        return jsonResponse({ ok: true });
      }
      const permission = /^\/v1\/runs\/([^/]+)\/grant$/.exec(path);
      if (permission && request.method === "POST") {
        const input = grant.parse(await readBoundedJson(request, WORK_BODY_LIMIT));
        return jsonResponse(
          await work.issueGrant({
            ...input,
            runnerId,
            runId: id.parse(decodeURIComponent(permission[1]!)),
          }),
        );
      }
      if (path === "/v1/events" && request.method === "POST") {
        const authorization = request.headers.get("authorization");
        if (!authorization || !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization))
          return jsonResponse({ error: "A run grant is required." }, 403);
        const input = event.parse(await readBoundedJson(request, EVENT_BODY_LIMIT));
        return jsonResponse(
          await work.event({ ...input, runnerId, token: authorization.slice(7) }),
        );
      }
      return null;
    } catch (error) {
      journalCaught(error, "http.createRunnerWorkHttp.json", null);
      if (error instanceof ProviderSignInRefused)
        return jsonResponse({ error: PLUGIN_SIGN_IN }, 409);
      const status = runnerFailureStatus(error);
      if (status === 409)
        return jsonResponse({ error: "Runner work is fenced.", code: "fenced" }, 409);
      if (status === 503) return jsonResponse({ error: "Paws is busy. Retry the request." }, 503);
      const denied = jsonResponse({ error: "Runner work request is denied or invalid." }, 403);
      return withRejectedFields(denied, error);
    }
  };
}
