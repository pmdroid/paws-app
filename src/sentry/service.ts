import {
  ConnectionError,
  approvedOrigin,
  type ConnectionCredential,
  type ConnectionOwner,
  type Connections,
  type ConnectionView,
} from "../connections";
import { deleteSettingSteps, readSettingSteps, updateSettingSteps, type Db, type Q } from "../db";
import { journalCaught } from "../journal";
import type { ToolContext } from "../tool-grants";
import type { RegistryTool, ToolSource } from "../tool-registry";
import {
  SENTRY_NUMERIC_ID,
  SENTRY_ORGANIZATION,
  SentryApiError,
  isSentryRegion,
  type SentryApi,
  type SentryRegion,
} from "./api";

export const SENTRY_PROVIDER = "sentry";
const MAX_PROJECTS = 20;
const RENEW_BEFORE_MS = 10 * 60_000;
const TEXT_LIMIT = 300;
const QUERY = /^[A-Za-z0-9 _.:!<>=*"'@/-]{0,200}$/;
const SCOPE_KEYS = /(^|[\s!])(project|projects|project\.id|project_id|organization|org)\s*:/i;
export const SENTRY_ISSUE_FIELDS = [
  "project",
  "issues",
  "issue",
  "id",
  "shortId",
  "title",
  "culprit",
  "level",
  "status",
  "count",
  "userCount",
  "firstSeen",
  "lastSeen",
  "permalink",
  "projectId",
  "projectSlug",
] as const;

export type SentryBinding = {
  region: SentryRegion;
  organization: string;
  projects: string[];
  validatedAt: number;
};

export type SentryScope = { region: SentryRegion; organization: string; projects: string[] };

export type SentryValidation =
  | { ok: true }
  | { ok: false; reason: "unauthorized" | "wrong_project" | "unreachable" | "invalid" };

export class SentryScopeError extends Error {
  override name = "SentryScopeError";
}

const bindingKey = (connectionId: string) => `sentry.binding:${connectionId}`;

export function sentryScope(value: unknown): SentryScope | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { region, organization, projects } = value as Record<string, unknown>;
  if (!isSentryRegion(region)) return null;
  if (typeof organization !== "string" || !SENTRY_ORGANIZATION.test(organization)) return null;
  if (!Array.isArray(projects) || projects.length === 0 || projects.length > MAX_PROJECTS)
    return null;
  if (!projects.every((project) => typeof project === "string" && SENTRY_NUMERIC_ID.test(project)))
    return null;
  return { region, organization, projects: [...new Set(projects as string[])].toSorted() };
}

export function* sentryBindingSteps(q: Q, connectionId: string) {
  const stored = yield* readSettingSteps(q, bindingKey(connectionId));
  if (stored === null) return null;
  const parsed = JSON.parse(stored) as SentryBinding;
  const scope = sentryScope(parsed);
  return scope === null ? null : { ...scope, validatedAt: parsed.validatedAt };
}

export function* saveSentryBindingSteps(q: Q, connectionId: string, binding: SentryBinding) {
  yield* updateSettingSteps(q, bindingKey(connectionId), () => JSON.stringify(binding));
}

export function* forgetSentryBindingSteps(q: Q, connectionId: string) {
  yield* deleteSettingSteps(q, bindingKey(connectionId));
}

function text(value: unknown, limit = TEXT_LIMIT): string | null {
  return typeof value === "string" ? value.slice(0, limit) : null;
}

function count(value: unknown): number | null {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function permalink(value: unknown): string | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  const sentry = url.hostname === "sentry.io" || url.hostname.endsWith(".sentry.io");
  return url.protocol === "https:" && sentry && !url.username && !url.password ? url.href : null;
}

export function sanitizedSentryIssue(raw: unknown, project: string): Record<string, unknown> {
  const issue = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const owner = (
    typeof issue.project === "object" && issue.project !== null ? issue.project : {}
  ) as Record<string, unknown>;
  const projectId = typeof owner.id === "number" ? String(owner.id) : owner.id;
  if (projectId !== project) throw new SentryScopeError("Sentry returned another project.");
  const id = typeof issue.id === "number" ? String(issue.id) : issue.id;
  if (typeof id !== "string" || !SENTRY_NUMERIC_ID.test(id))
    throw new SentryScopeError("Sentry returned an issue without an ID.");
  return {
    id,
    shortId: text(issue.shortId, 64),
    title: text(issue.title),
    culprit: text(issue.culprit),
    level: text(issue.level, 16),
    status: text(issue.status, 32),
    count: count(issue.count),
    userCount: count(issue.userCount),
    firstSeen: text(issue.firstSeen, 40),
    lastSeen: text(issue.lastSeen, 40),
    permalink: permalink(issue.permalink),
    projectId,
    projectSlug: text(owner.slug, 100),
  };
}

export async function validateSentryScope(
  api: SentryApi,
  scope: SentryScope,
  token: string,
  signal: AbortSignal,
): Promise<SentryValidation> {
  for (const project of scope.projects) {
    try {
      const found = await api.listIssues({
        region: scope.region,
        organization: scope.organization,
        token,
        project,
        query: "",
        limit: 1,
        signal,
      });
      if (!Array.isArray(found)) return { ok: false, reason: "invalid" };
      for (const issue of found) sanitizedSentryIssue(issue, project);
    } catch (error) {
      if (error instanceof SentryScopeError) return { ok: false, reason: "wrong_project" };
      if (error instanceof SentryApiError) {
        if (error.status === 401 || error.status === 403)
          return { ok: false, reason: "unauthorized" };
        if (error.status === 400 || error.status === 404)
          return { ok: false, reason: "wrong_project" };
      }
      journalCaught(error, "sentry.validate", null);
      return { ok: false, reason: "unreachable" };
    }
  }
  return { ok: true };
}

export type SentryService = {
  renew(owner: ConnectionOwner, view: ConnectionView): Promise<void>;
  credential(owner: ConnectionOwner, view: ConnectionView): Promise<ConnectionCredential>;
  source(): ToolSource;
};

export function openSentryService(options: {
  db: Db;
  connections: Connections;
  api: SentryApi;
  now?: () => number;
}): SentryService {
  const { db, connections } = options;
  const now = options.now ?? Date.now;

  async function renew(owner: ConnectionOwner, view: ConnectionView): Promise<void> {
    const { api } = options;
    const installation = view.externalInstallationId;
    if (view.identityKind !== "app_installation" || installation === null)
      throw new ConnectionError("Paws can't renew this Sentry connection.", 409);
    await connections.refresh(owner, view.id, async (_secret, signal) => {
      const next = await api.renew(installation, signal);
      return {
        accessToken: next.token,
        refreshToken: next.refreshToken,
        expiresAt: next.expiresAt,
      };
    });
  }

  function due(view: ConnectionView): boolean {
    return (
      view.identityKind === "app_installation" &&
      view.expiresAt !== null &&
      view.expiresAt - now() <= RENEW_BEFORE_MS
    );
  }

  async function readCredential(owner: ConnectionOwner, view: ConnectionView) {
    if (due(view)) await renew(owner, view);
    return connections.read(owner, view.id, approvedOrigin(view.endpoint));
  }

  function tools(origin: SentryRegion, owner: ConnectionOwner): RegistryTool[] {
    const projectSchema = { type: "string", pattern: SENTRY_NUMERIC_ID.source };
    const resource = (args: Record<string, unknown>) =>
      typeof args.project === "string" && SENTRY_NUMERIC_ID.test(args.project)
        ? args.project
        : null;

    async function scoped(credential: ConnectionCredential, project: string) {
      if (credential.kind !== "secret") throw new SentryScopeError("No Sentry token.");
      const binding = await db.run((q) => sentryBindingSteps(q, credential.id));
      if (binding?.region !== origin || !binding.projects.includes(project))
        throw new SentryScopeError("That project isn't approved for this connection.");
      return { binding, token: credential.accessToken };
    }

    async function read<T>(credential: ConnectionCredential, run: () => Promise<T>): Promise<T> {
      try {
        return await run();
      } catch (error) {
        if (error instanceof SentryApiError && error.status === 401)
          await connections
            .reportHealth(owner, credential.id, credential.revision, "unauthorized")
            .catch((caught: unknown) => journalCaught(caught, "sentry.health", null));
        throw error;
      }
    }

    return [
      {
        operation: "sentry.list_issues",
        description:
          "Lists Sentry issues in one approved project, newest first, with title, level, status, counts and dates. No events, stack traces, request data or replays.",
        inputSchema: {
          type: "object",
          properties: {
            project: { ...projectSchema, description: "The approved Sentry project ID." },
            query: {
              type: "string",
              maxLength: 200,
              description: "Optional Sentry search, such as is:unresolved level:error.",
            },
            limit: { type: "integer", minimum: 1, maximum: 25 },
          },
          required: ["project"],
          additionalProperties: false,
        },
        resource,
        origin,
        fields: SENTRY_ISSUE_FIELDS,
        async invoke({ args, resource: project, credential, signal }) {
          const { binding, token } = await scoped(credential, project);
          const query = typeof args.query === "string" ? args.query.trim() : "is:unresolved";
          if (!QUERY.test(query) || SCOPE_KEYS.test(query))
            throw new SentryScopeError("The search may not name a project or organization.");
          const limit = typeof args.limit === "number" ? args.limit : 10;
          const found = await read(credential, () =>
            options.api.listIssues({
              region: binding.region,
              organization: binding.organization,
              token,
              project,
              query,
              limit,
              signal,
            }),
          );
          if (!Array.isArray(found)) throw new SentryScopeError("Sentry returned no list.");
          return {
            project,
            issues: found.slice(0, limit).map((issue) => sanitizedSentryIssue(issue, project)),
          };
        },
      },
      {
        operation: "sentry.get_issue",
        description:
          "Reads one Sentry issue from an approved project: title, level, status, counts and dates. No events, stack traces, request data or replays.",
        inputSchema: {
          type: "object",
          properties: {
            project: { ...projectSchema, description: "The approved Sentry project ID." },
            issue: { type: "string", pattern: SENTRY_NUMERIC_ID.source },
          },
          required: ["project", "issue"],
          additionalProperties: false,
        },
        resource,
        origin,
        fields: SENTRY_ISSUE_FIELDS,
        async invoke({ args, resource: project, credential, signal }) {
          const { binding, token } = await scoped(credential, project);
          const issue = String(args.issue);
          const found = await read(credential, () =>
            options.api.getIssue({
              region: binding.region,
              organization: binding.organization,
              token,
              issue,
              signal,
            }),
          );
          const shown = sanitizedSentryIssue(found, project);
          if (shown.id !== issue) throw new SentryScopeError("Sentry returned another issue.");
          return { issue: shown };
        },
      },
    ];
  }

  return {
    renew,
    credential: readCredential,
    source: () => ({
      id: "sentry",
      async tools(context: ToolContext) {
        const owner = { workspaceId: context.workspaceId, memberId: null };
        const views = (await connections.list(owner)).filter(
          (view) =>
            view.provider === SENTRY_PROVIDER &&
            (view.state === "active" || view.state === "expired"),
        );
        const origins = new Set<SentryRegion>();
        for (const view of views) {
          if (due(view))
            await renew(owner, view).catch((error: unknown) =>
              journalCaught(error, "sentry.renew", null),
            );
          const origin = approvedOrigin(view.endpoint);
          if (isSentryRegion(origin)) origins.add(origin);
        }
        return [...origins].flatMap((origin) => tools(origin, owner));
      },
    }),
  };
}
