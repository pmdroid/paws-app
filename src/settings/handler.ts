import { ChooseAgent, workspaceAgentChoiceSteps, chooseWorkspaceAgentSteps, type Db } from "../db";
import { journalCaught } from "../journal";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  ENV_SETTINGS,
  envSettingChangeRefusal,
  environmentSources,
  loadDeploymentDefaults,
  readMergeSettings,
  DEFAULT_QUEUE_START_TIMEOUT_HOURS,
  loadSettings,
  parseAgentSettings,
  parseQueueSettings,
  readAgentSettings,
  readSettingSections,
  SETTINGS_SECTIONS,
  readSettingsDefaults,
  readQueueSettings,
  writeAgentSettings,
  type AgentProfiles,
  type ImplementerName,
  type QueueSettings,
  type AgentSettings,
  type DeploymentDefaults,
  type EnvSource,
} from "../config";
import { isWorkspaceAdmin } from "../workspace";
import { reviewerRunnerWarnings, type RunnerReadiness } from "./reviewer-runners";
import { checkAgentDefaults, type AgentFleet } from "./agent-fleet";

export type AgentSettingsOptions = {
  workspaceChoice?: { store: Db; workspaceId: string; userId: string };
  trustedOrigin?: string;
  home: string;
  csrfToken: string;
  repos?: string[];
  role?: string;
  applyToWaiting?: () => Promise<number>;
  audit?: (action: string, subject: string) => Promise<void>;
  runnerReadiness?: (agent: ImplementerName) => RunnerReadiness[] | Promise<RunnerReadiness[]>;
  fleet?: () => Promise<AgentFleet>;
  now?: () => number;
};

function settingsRevision(home: string): string {
  const sections = readSettingSections(home);
  const text = JSON.stringify(SETTINGS_SECTIONS.map((name) => sections[name] ?? null));
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function agentSettingsView(settings: AgentSettings, env: EnvSource) {
  const view = (role: "implementer" | "reviewer") => ({
    ...settings.defaults[role],
    source: { variable: ENV_SETTINGS[role].agent },
    sources: environmentSources(env, role),
  });

  const environmentOnly = (role: "reviewerFallback") => {
    const profile = settings.defaults[role];
    return profile
      ? { [role]: { ...profile, source: { variable: ENV_SETTINGS[role].agent } } }
      : {};
  };
  return {
    ...settings,
    defaults: {
      implementer: view("implementer"),
      reviewer: view("reviewer"),
      ...environmentOnly("reviewerFallback"),
    },
  };
}

export function ciFixSettingsView(ciFixAttempts: number, env: EnvSource) {
  const source = environmentSources(env, "merge").ciFixAttempts;
  return { ciFixAttempts, ...(source ? { source } : {}) };
}

export const CI_FIX_ATTEMPTS_NOT_SAVED = `CI fix attempts are not a saved setting. Set ${ENV_SETTINGS.merge.ciFixAttempts} in the service environment, or limits.ci_fix_attempts in a repository's .agents/paws.yaml.`;

type DefaultProfiles = DeploymentDefaults["profiles"];

function sameField(sent: Record<string, unknown>, shown: object | undefined, field: string) {
  const value = (shown ?? {}) as Record<string, unknown>;
  return (sent[field] ?? null) === (value[field] ?? null);
}

function profileRefusal(
  deployment: DeploymentDefaults,
  defaults: Record<string, unknown>,
  shown: Partial<DefaultProfiles> | undefined,
): string | null {
  for (const role of ["implementer", "reviewer"] as const) {
    if (defaults[role] === undefined) continue;
    const sent: Record<string, unknown> = isRecord(defaults[role]) ? defaults[role] : {};
    for (const field of ["agent", "model", "effort"] as const) {
      if (sameField(sent, deployment.profiles[role], field)) continue;
      if (sameField(sent, shown?.[role], field)) continue;
      return (
        envSettingChangeRefusal(deployment.env ?? {}, role, field) ??
        `Comes from ${ENV_SETTINGS[role][field]}. Set it in the service environment.`
      );
    }
  }
  return null;
}

const SETTINGS_PATH = "/api/settings/agents";

export async function handleAgentSettingsRequest(
  request: Request,
  options: AgentSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Agent settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can view and change agent settings." }, 403);
  const scope = options.workspaceChoice;
  if (request.method === "GET" && url.pathname === SETTINGS_PATH) {
    try {
      const config = loadSettings(options.home);
      const env = config.deploymentDefaults.env ?? {};
      return json({
        ...agentSettingsView(readAgentSettings(config), env),
        workspaceChoice: scope
          ? await scope.store.run((q) => workspaceAgentChoiceSteps(q, scope.workspaceId))
          : undefined,
        merge: ciFixSettingsView(readMergeSettings(config).ciFixAttempts, env),
        queue: readQueueSettings(config),
        revision: settingsRevision(options.home),
      });
    } catch (caughtError1) {
      journalCaught(caughtError1, "handler.handleAgentSettingsRequest.loadSettings", null);
      return json({ error: "Agent settings could not be read" }, 503);
    }
  }
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let body: unknown;
  try {
    body = await readJson(request);
  } catch (caughtError2) {
    journalCaught(caughtError2, "handler.handleAgentSettingsRequest.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  // Why: Older queue forms echo the whole GET view. Only a separate choice request can change the agent.
  if (
    isRecord(body) &&
    isRecord(body.queue) &&
    isRecord(body.workspaceChoice) &&
    Array.isArray(body.workspaceChoice.agents) &&
    !Object.hasOwn(body.workspaceChoice, "agent")
  )
    delete body.workspaceChoice;
  if (isRecord(body) && Object.hasOwn(body, "workspaceChoice")) {
    if (!scope) return json({ error: "Workspace required" }, 403);
    const parsed = ChooseAgent.safeParse(body.workspaceChoice);
    if (Object.keys(body).length !== 1 || !parsed.success)
      return json({ error: "Invalid agent choice" }, 400);
    const status = await scope.store.transaction((q) =>
      chooseWorkspaceAgentSteps(q, scope, parsed.data, Date.now()),
    );
    return json(
      status === 200
        ? { ok: true }
        : { error: status === 409 ? "Agent settings changed" : "Agent unavailable" },
      status,
    );
  }
  const deployment = readSettingsDefaults(options.home) ?? loadDeploymentDefaults();
  let settings;
  let queueBody: unknown;
  let applyToWaiting = false;
  let confirmed = false;
  let expectedRevision: string | undefined;
  let profileDefaults: Record<string, unknown> = {};
  try {
    const {
      merge,
      queue,
      applyToWaiting: apply,
      revision,
      confirm,
      defaults = {},
      failoverContext: _failoverContext,
      allowed: _allowed,
      ...agents
    }: Record<string, unknown> = isRecord(body) ? body : {};
    if (confirm !== undefined && typeof confirm !== "boolean")
      throw new Error("confirm must be a boolean");
    confirmed = confirm === true;
    if (apply !== undefined && typeof apply !== "boolean")
      throw new Error("applyToWaiting must be a boolean");
    if (revision !== undefined && typeof revision !== "string")
      throw new Error("revision must be a string");
    applyToWaiting = apply === true;
    expectedRevision = revision;
    if (!isRecord(body) || !isRecord(defaults)) throw new Error("Expected agent settings");
    for (const [field, group] of [
      ["reviewerFallback", "reviewerFallback"],
      ["reviewer_fallback", "reviewerFallback"],
    ] as const)
      if (field in defaults || field in agents)
        throw new Error(`Configure ${field} with ${Object.values(ENV_SETTINGS[group]).join(", ")}`);
    if (merge !== undefined) throw new Error(CI_FIX_ATTEMPTS_NOT_SAVED);
    profileDefaults = defaults;
    settings = parseAgentSettings({ ...agents, defaults: { ...defaults, ...deployment.profiles } });
    queueBody = queue;
  } catch (error) {
    journalCaught(error, "handler.handleAgentSettingsRequest.isRecord", null);
    return json({ error: error instanceof Error ? error.message : "Invalid agent settings" }, 400);
  }
  let previousQueue: QueueSettings | null = null;
  let previousSettings: AgentSettings | undefined;
  try {
    const config = loadSettings(options.home);
    previousSettings = readAgentSettings(config);
    previousQueue = readQueueSettings(config);
  } catch (caughtError3) {
    journalCaught(caughtError3, "handler.handleAgentSettingsRequest.loadSettings", null);
  }
  const refusal = profileRefusal(deployment, profileDefaults, previousSettings?.defaults);
  if (refusal !== null) return json({ error: refusal }, 409);
  let queue: QueueSettings | undefined;
  try {
    if (queueBody !== undefined)
      queue = {
        ...(previousQueue ?? {
          startTimeoutHours: DEFAULT_QUEUE_START_TIMEOUT_HOURS,
          maxRunningPerOwner: null,
        }),
        ...parseQueueSettings(queueBody),
      };
  } catch (error) {
    journalCaught(error, "handler.handleAgentSettingsRequest.parseMergeSettings", null);
    return json({ error: error instanceof Error ? error.message : "Invalid agent settings" }, 400);
  }
  if (expectedRevision !== undefined && expectedRevision !== settingsRevision(options.home))
    return json(
      {
        error: "Settings changed since they were loaded. Reload them and apply your change again.",
        revision: settingsRevision(options.home),
      },
      409,
    );
  let fleetWarnings: string[] = [];
  if (options.fleet && !sameDefaults(previousSettings?.defaults, settings.defaults)) {
    let check;
    try {
      check = checkAgentDefaults(
        settings.defaults,
        await options.fleet(),
        options.now?.() ?? Date.now(),
        true,
      );
    } catch (caughtError6) {
      journalCaught(caughtError6, "handler.handleAgentSettingsRequest.fleet", null);
      return json({ error: "Runner model catalogs could not be read" }, 503);
    }
    if (check.refusals.length)
      return json({ error: check.refusals.join(" "), refusals: check.refusals }, 400);
    if (check.warnings.length && !confirmed)
      return json(
        {
          error: "Confirm these warnings to save the agent defaults.",
          warnings: check.warnings,
          confirmRequired: true,
        },
        409,
      );
    fleetWarnings = check.warnings;
  }
  let savedQueue: QueueSettings;
  let waitingRuns = 0;
  try {
    await writeAgentSettings(options.home, settings, queue);
    const config = loadSettings(options.home);
    savedQueue = queue ?? readQueueSettings(config);
    if (
      applyToWaiting &&
      !Bun.deepEquals(profileSettings(previousSettings), profileSettings(settings))
    )
      waitingRuns = (await options.applyToWaiting?.()) ?? 0;
  } catch (caughtError4) {
    journalCaught(caughtError4, "handler.handleAgentSettingsRequest.writeAgentSettings", null);
    return json({ error: "Agent settings could not be saved" }, 503);
  }
  const hoursBefore = previousQueue?.startTimeoutHours ?? DEFAULT_QUEUE_START_TIMEOUT_HOURS;
  if (queue !== undefined && queue.startTimeoutHours !== hoursBefore)
    await options.audit?.(
      "settings.queue-start-timeout",
      `Queue start timeout ${hoursBefore} h → ${queue.startTimeoutHours} h`,
    );
  const capBefore = previousQueue?.maxRunningPerOwner ?? null;
  if (queue !== undefined && queue.maxRunningPerOwner !== capBefore)
    await options.audit?.(
      "settings.queue-owner-cap",
      `Running tasks per owner ${capBefore ?? "no cap"} → ${queue.maxRunningPerOwner ?? "no cap"}`,
    );
  let warnings: string[] = [...fleetWarnings];
  try {
    if (options.runnerReadiness)
      warnings.push(...(await reviewerRunnerWarnings(settings, options.runnerReadiness)));
  } catch (caughtError5) {
    journalCaught(caughtError5, "handler.handleAgentSettingsRequest.runnerReadiness", null);
  }
  return json({
    ...agentSettingsView(settings, deployment.env ?? {}),
    workspaceChoice: scope
      ? await scope.store.run((q) => workspaceAgentChoiceSteps(q, scope.workspaceId))
      : undefined,
    merge: ciFixSettingsView(deployment.ciFixAttempts, deployment.env ?? {}),
    queue: savedQueue,
    revision: settingsRevision(options.home),
    ...(applyToWaiting ? { waitingRuns } : {}),
    ...(warnings.length ? { warnings } : {}),
  });
}

function profileSettings(settings: AgentSettings | undefined) {
  return [settings?.defaults.reviewerFallback, settings?.presets ?? {}];
}

function sameDefaults(previous: AgentProfiles | undefined, next: AgentProfiles): boolean {
  if (!previous) return false;
  const key = (defaults: AgentProfiles) =>
    JSON.stringify(
      [defaults.reviewerFallback].map((profile) =>
        profile ? [profile.agent, profile.model] : null,
      ),
    );
  return key(previous) === key(next);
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
