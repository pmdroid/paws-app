import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type EventSource,
} from "../../../src/plugins/api";

const level = z.enum(["warning", "error", "fatal"]);
const levels: readonly string[] = level.options;
const values = z.strictObject({
  organization: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .meta({ title: "Organization" }),
  projects: z
    .record(
      z.string(),
      z.strictObject({
        repository: z.string().min(1).meta({ title: "Repository" }),
        min_level: level.optional().meta({ title: "Min level" }),
        min_events: z.int().min(1).optional().meta({ title: "Min events" }),
      }),
    )
    .meta({ title: "Projects" }),
  start: z.enum(["propose", "start"]).default("propose").meta({ title: "Start" }),
  max_per_day: z.int().min(1).max(50).default(5).meta({ title: "Max per day" }),
  start_as: z.string().min(1).meta({ title: "Start as" }),
});
const secrets = z.strictObject({
  "client-secret": z.string().meta({
    title: "Integration client secret",
    credentialKind: "sentry-client-secret",
  }),
  token: z.string().meta({
    title: "Read token for issue details",
    credentialKind: "sentry-token",
  }),
});
const definition = definePlugin({
  kind: "event-source",
  name: "sentry",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values, secrets }),
});

type Settings = z.output<typeof values>;
type Payload = {
  action: string;
  data: {
    issue: {
      id: string;
      title: string;
      level: string;
      count: string;
      project: { slug: string };
      organization?: { slug: string };
    };
  };
};

export default function plugin(): EventSource {
  return {
    definition,
    async webhook(context, request) {
      const secret = await context.secret("client-secret");
      if (!secret) return { verified: false, reason: "missing_secret" };
      const signature = request.headers["sentry-hook-signature"];
      if (!signature) return { verified: false, reason: "missing_signature" };
      const mac = createHmac("sha256", secret).update(request.body).digest();
      if (
        !/^[a-f0-9]{64}$/i.test(signature) ||
        !timingSafeEqual(mac, Buffer.from(signature, "hex"))
      )
        return { verified: false, reason: "bad_signature" };
      const { organization, projects } = (await context.settings()) as Settings;
      const empty = {
        verified: true,
        deliveryId: request.headers["sentry-hook-request-id"] ?? null,
        signals: [],
      } as const;
      try {
        const { action, data } = JSON.parse(new TextDecoder().decode(request.body)) as Payload;
        if (!["created", "regression", "regressed"].includes(action)) return empty;
        const issue = data.issue;
        if (!/^\d+$/.test(issue.id) || typeof issue.title !== "string")
          return { verified: false, reason: "bad_payload" };
        const project = issue.project.slug;
        if (
          !Object.hasOwn(projects, project) ||
          (issue.organization && issue.organization.slug !== organization)
        )
          return empty;
        const mapping = projects[project]!;
        if (
          levels.indexOf(issue.level) < levels.indexOf(mapping.min_level ?? "error") ||
          !(Number(issue.count) >= (mapping.min_events ?? 1))
        )
          return empty;
        return {
          ...empty,
          signals: [
            {
              source: "event-source:sentry",
              fingerprint: `sentry:${issue.id}`,
              occurredAtMs: context.now(),
              repository: mapping.repository,
              title: issue.title.slice(0, 180),
              brief: `Sentry issue ${issue.id} in ${project} has ${Number(issue.count)} events. ${issue.title.slice(0, 1000)}`,
              severity: issue.level === "warning" ? "medium" : "high",
              links: [
                {
                  label: "Sentry issue",
                  url: `https://${organization}.sentry.io/issues/${issue.id}/`,
                },
              ],
            },
          ],
        };
      } catch {
        return { verified: false, reason: "bad_payload" };
      }
    },
    async check(context) {
      const { organization, projects } = (await context.settings()) as Settings;
      const secret = await context.secret("client-secret");
      const token = await context.secret("token");
      const mapped = Object.keys(projects ?? {}).length;
      const rows: { label: string; ok: boolean; detail: string; warn?: boolean }[] = [
        secret
          ? { label: "Webhook", ok: true, detail: "client secret saved; Paws checks each delivery" }
          : {
              label: "Webhook",
              ok: false,
              detail: "no client secret, so Paws refuses every Sentry delivery",
            },
        mapped > 0
          ? {
              label: "Projects",
              ok: true,
              detail: `${mapped} ${mapped === 1 ? "project" : "projects"} mapped to a repository`,
            }
          : {
              label: "Projects",
              ok: true,
              warn: true,
              detail: "no project is mapped to a repository",
            },
      ];
      if (!token)
        return [
          ...rows,
          {
            label: "Read token",
            ok: true,
            warn: true,
            detail: "no read token, so work starts with only the webhook's summary",
          },
        ];
      try {
        const result = await fetch(
          `https://sentry.io/api/0/organizations/${encodeURIComponent(organization)}/`,
          {
            signal: context.signal,
            redirect: "error",
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        await result.body?.cancel();
        rows.push(
          result.ok
            ? { label: "Read token", ok: true, detail: `reads ${organization}` }
            : {
                label: "Read token",
                ok: false,
                detail:
                  result.status === 401 || result.status === 403 || result.status === 404
                    ? `Sentry refused the token for ${organization}`
                    : `Sentry answered ${result.status}`,
              },
        );
      } catch {
        rows.push({
          label: "Read token",
          ok: true,
          warn: true,
          detail: "Paws could not reach Sentry",
        });
      }
      return rows;
    },
    async details(context, fingerprint) {
      const id = /^sentry:(\d+)$/.exec(fingerprint)?.[1];
      const token = await context.secret("token");
      if (!id || !token) return null;
      const { organization } = (await context.settings()) as Settings;
      const result = await fetch(
        `https://sentry.io/api/0/organizations/${encodeURIComponent(organization)}/issues/${id}/`,
        {
          signal: context.signal,
          redirect: "error",
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (!result.ok) return null;
      const { title, culprit, count, status } = (await result.json()) as Record<string, unknown>;
      return JSON.stringify({ title, culprit, count, status }).slice(0, 4096);
    },
  };
}
