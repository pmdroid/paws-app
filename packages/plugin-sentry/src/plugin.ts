import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  extension,
  PLUGIN_API_VERSION,
  pluginSettings,
  type ExtensionCheck,
  type Paws,
  type Signal,
  type SignedRequest,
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
const needs = ["signals"] as const;
type Sentry = Paws<typeof needs>;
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

/* Security: Only the integration's client secret can make this signature, so anyone else's message reports nothing. */
async function isSigned(paws: Sentry, { headers, body }: SignedRequest) {
  const secret = await paws.secret("client-secret");
  const signature = headers["sentry-hook-signature"];
  if (!secret || !signature || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const mac = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(mac, Buffer.from(signature, "hex"));
}

/* Invariant: Undefined when the alert isn't about a new error of a mapped project that is bad enough. Throws when it isn't an alert of Sentry. */
function signalOf(body: Uint8Array, { organization, projects }: Settings): Signal | undefined {
  const { action, data } = JSON.parse(new TextDecoder().decode(body)) as Payload;
  if (!["created", "regression", "regressed"].includes(action)) return;
  const { issue } = data;
  if (!/^\d+$/.test(issue.id) || typeof issue.title !== "string")
    throw new Error("The issue has no ID or title.");
  const project = issue.project.slug;
  if (!Object.hasOwn(projects, project)) return;
  if (issue.organization && issue.organization.slug !== organization) return;
  const { repository, min_level = "error", min_events = 1 } = projects[project]!;
  if (levels.indexOf(issue.level) < levels.indexOf(min_level)) return;
  const events = Number(issue.count);
  if (!(events >= min_events)) return;
  return {
    repository,
    key: `sentry:${issue.id}`,
    title: issue.title.slice(0, 180),
    text: `Sentry issue ${issue.id} in ${project} has ${events} events. ${issue.title.slice(0, 1000)}`,
    links: [
      { label: "Sentry issue", url: `https://${organization}.sentry.io/issues/${issue.id}/` },
    ],
  };
}

async function request(paws: Sentry, message: SignedRequest) {
  if (!(await isSigned(paws, message))) return { verified: false };
  let signal: Signal | undefined;
  try {
    signal = signalOf(message.body, (await paws.settings()) as Settings);
  } catch {
    // Security: What Paws can't read as an alert gets the same answer as a wrong signature.
    return { verified: false };
  }
  if (signal) await paws.signals.report(signal);
  return { verified: true };
}

async function health(paws: Sentry): Promise<ExtensionCheck[]> {
  const { organization, projects } = (await paws.settings()) as Settings;
  const secret = await paws.secret("client-secret");
  const token = await paws.secret("token");
  const mapped = Object.keys(projects ?? {}).length;
  const rows: ExtensionCheck[] = [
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
        signal: paws.signal,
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
}

async function details(paws: Sentry, key: string): Promise<string | null> {
  const id = /^sentry:(\d+)$/.exec(key)?.[1];
  const token = await paws.secret("token");
  if (!id || !token) return null;
  const { organization } = (await paws.settings()) as Settings;
  const result = await fetch(
    `https://sentry.io/api/0/organizations/${encodeURIComponent(organization)}/issues/${id}/`,
    {
      signal: paws.signal,
      redirect: "error",
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (!result.ok) return null;
  const { title, culprit, count, status } = (await result.json()) as Record<string, unknown>;
  return JSON.stringify({ title, culprit, count, status }).slice(0, 4096);
}

export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "sentry",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.2.0",
      needs,
      settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values, secrets }),
    },
    request,
    health,
    details,
  });
