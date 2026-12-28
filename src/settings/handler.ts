import { journalCaught } from "../journal";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  ENV_SETTINGS,
  environmentSources,
  DEFAULT_QUEUE_START_TIMEOUT_HOURS,
  loadSettings,
  parseQueueSettings,
  readMergeSettings,
  readQueueSettings,
  readSettingSections,
  writeQueueSettings,
  type EnvSource,
  type QueueSettings,
} from "../config";
import { isWorkspaceAdmin } from "../workspace";

export type QueueSettingsOptions = {
  trustedOrigin?: string;
  home: string;
  csrfToken: string;
  repos?: string[];
  role?: string;
  audit?: (action: string, subject: string) => Promise<void>;
};

function settingsRevision(home: string): string {
  const text = JSON.stringify(readSettingSections(home).queue ?? null);
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

export function ciFixSettingsView(ciFixAttempts: number, env: EnvSource) {
  const source = environmentSources(env, "merge").ciFixAttempts;
  return { ciFixAttempts, ...(source ? { source } : {}) };
}

export const CI_FIX_ATTEMPTS_NOT_SAVED = `CI fix attempts are not a saved setting. Set ${ENV_SETTINGS.merge.ciFixAttempts} in the service environment, or limits.ci_fix_attempts in a repository's .agents/paws.yaml.`;

const SETTINGS_PATH = "/api/settings/queue";

function queueView(home: string) {
  const config = loadSettings(home);
  return {
    merge: ciFixSettingsView(
      readMergeSettings(config).ciFixAttempts,
      config.deploymentDefaults.env ?? {},
    ),
    queue: readQueueSettings(config),
    revision: settingsRevision(home),
  };
}

export async function handleQueueSettingsRequest(
  request: Request,
  options: QueueSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Queue settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can view and change queue settings." }, 403);
  if (request.method === "GET") {
    try {
      return json(queueView(options.home));
    } catch (error) {
      journalCaught(error, "handler.handleQueueSettingsRequest.queueView", null);
      return json({ error: "Queue settings could not be read" }, 503);
    }
  }
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let body: unknown;
  try {
    body = await readJson(request);
  } catch (error) {
    journalCaught(error, "handler.handleQueueSettingsRequest.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  let change: Partial<QueueSettings>;
  let expectedRevision: string | undefined;
  try {
    if (!isRecord(body)) throw new Error("Expected queue settings");
    const { queue, revision, ...rest } = body;
    if (rest["merge"] !== undefined) throw new Error(CI_FIX_ATTEMPTS_NOT_SAVED);
    const [unknown] = Object.keys(rest);
    if (unknown !== undefined) throw new Error(`Unknown setting: ${unknown}`);
    if (revision !== undefined && typeof revision !== "string")
      throw new Error("revision must be a string");
    expectedRevision = revision;
    change = parseQueueSettings(queue);
  } catch (error) {
    journalCaught(error, "handler.handleQueueSettingsRequest.parseQueueSettings", null);
    return json({ error: error instanceof Error ? error.message : "Invalid queue settings" }, 400);
  }
  let previous: QueueSettings = {
    startTimeoutHours: DEFAULT_QUEUE_START_TIMEOUT_HOURS,
    maxRunningPerOwner: null,
  };
  try {
    previous = readQueueSettings(loadSettings(options.home));
  } catch (error) {
    journalCaught(error, "handler.handleQueueSettingsRequest.loadSettings", null);
  }
  if (expectedRevision !== undefined && expectedRevision !== settingsRevision(options.home))
    return json(
      {
        error: "Settings changed since they were loaded. Reload them and apply your change again.",
        revision: settingsRevision(options.home),
      },
      409,
    );
  const queue = { ...previous, ...change };
  let view: ReturnType<typeof queueView>;
  try {
    await writeQueueSettings(options.home, queue);
    view = queueView(options.home);
  } catch (error) {
    journalCaught(error, "handler.handleQueueSettingsRequest.writeQueueSettings", null);
    return json({ error: "Queue settings could not be saved" }, 503);
  }
  if (queue.startTimeoutHours !== previous.startTimeoutHours)
    await options.audit?.(
      "settings.queue-start-timeout",
      `Queue start timeout ${previous.startTimeoutHours} h → ${queue.startTimeoutHours} h`,
    );
  if (queue.maxRunningPerOwner !== previous.maxRunningPerOwner)
    await options.audit?.(
      "settings.queue-owner-cap",
      `Running tasks per owner ${previous.maxRunningPerOwner ?? "no cap"} → ${queue.maxRunningPerOwner ?? "no cap"}`,
    );
  return json(view);
}

export function localRequest(request: Request, trustedOrigin?: string): boolean {
  const url = new URL(request.url);
  if (
    trustedOrigin === undefined
      ? !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      : url.origin !== trustedOrigin
  )
    return false;
  const host = request.headers.get("host");
  if (host !== null && host.toLowerCase() !== url.host.toLowerCase()) return false;
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return false;
  return request.headers.get("sec-fetch-site") !== "cross-site";
}

export function sameToken(token: string | null, expected: string): boolean {
  if (token === null) return false;
  const actual = Buffer.from(token);
  const correct = Buffer.from(expected);
  return actual.length === correct.length && timingSafeEqual(actual, correct);
}

export async function readJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    throw new Error("Expected JSON");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > 128 * 1024) {
        await reader.cancel();
        throw new Error("Body too large");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
